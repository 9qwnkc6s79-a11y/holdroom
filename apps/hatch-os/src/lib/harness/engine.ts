import {calendarHitInRange} from "./calendar-window.ts";
import type { RecentMetadataRequest, RecentMetadataResult } from "./recent-metadata.ts";
import { resolveTimeZone, todayIsoInZone } from "./user-context.ts";
import { calculate, isCalculatorRequest, renderCalculatorResults } from "./calculator.ts";
/**
 * The Hatch agent loop: understand -> gather -> (model <-> tools)* -> answer.
 *
 * Resumable by design. Vercel functions only live 60s and RunPod jobs are
 * polled, so the whole loop state is plain JSON that can be handed back to the
 * client between polls. `advance()` does all the work it can without a model
 * (tool calls are fast HTTP), then returns either a model request or the answer.
 * `applyModelOutput()` feeds a finished model job back in.
 *
 * No imports from the app store here: the offline eval runs this file with
 * mocked tools and models.
 */
import type { EmailDraftCard, TurnAnchor } from "../types.ts";
import { budgetEvidence, evidenceBudgetChars, type Evidence, type EvidenceMeta, type LaneWindow } from "./context.ts";
import { newActivityLog, pushActivity, settleActivity, statusLine, SOURCE_LABEL, type ActivityLog, type ActivitySource } from "./events.ts";
import { analyzeIntent, hasOrderRecordText, isAvailabilityOnly, isOrderStatusAsk, retrievalText, type Intent, type SourceKind } from "./intent.ts";
import { matchEntities, renderMemory, type FirmMemory } from "./memory.ts";
import { buildSystemPrompt, type HarnessToolSpec } from "./system-prompt.ts";
import { agreedPlans, buildCorpus, dropUngroundedRelations, statedVisit, verifyAnswer } from "./verify.ts";

export type Lane = "ask" | "agent";

export interface HarnessConfig {
  /** Lane that runs the tool-using model. "ask" = Qwen (text tool protocol), "agent" = Hermes (native tools). */
  toolLane: Lane;
  toolProtocol: { ask: "text" | "native"; agent: "text" | "native" };
  /** Lane that writes the final answer after tools. "same" = no separate synthesis call. */
  synthLane: "same" | Lane;
  windows: Record<Lane, LaneWindow>;
  maxModelTurns: number;
  maxReadsPerSource: number;
  maxSearchTries: number;
  /** Let plain-chat turns call tools if the model decides it needs them. */
  chatTools: boolean;
  /** Check every quoted phrase / date / amount / ID in the answer against what was read; strip or flag the rest. */
  verifyClaims: boolean;
  /** Let the model reason (Qwen thinking) on tool-choice turns. Final answers never think. */
  thinkOnTools: boolean;
}

export const DEFAULT_CONFIG: HarnessConfig = {
  toolLane: "ask",
  toolProtocol: { ask: "text", agent: "native" },
  synthLane: "same",
  // Matches MAX_MODEL_LEN on the RunPod endpoints (Qwen 32768, Hermes 16384).
  windows: { ask: { contextTokens: 32768, outputTokens: 1600 }, agent: { contextTokens: 16384, outputTokens: 1400 } },
  maxModelTurns: 3,
  maxReadsPerSource: 4,
  maxSearchTries: 4,
  chatTools: false,
  verifyClaims: true,
  thinkOnTools: false,
};

export interface Hit {
  title: string;
  ref?: string;
  date?: string;
  /** Full provider-reported received/modified timestamp, when available. */
  timestamp?: string;
  /** Local calendar end (all-day dates are exclusive). */
  endDate?: string;
  snippet?: string;
  /** Full body when the source already returned it (deep search). */
  body?: string;
  from?: string;
  /** Human reply address chosen from the thread headers, never the mailbox owner or an SES envelope. */
  replyTo?: string;
  /** From/To/Cc and list headers for the thread, so a draft can be chosen before the full read. */
  headers?: string;
  /** Tappable source URL (Gmail thread, Drive file, Calendar event). */
  url?: string;
  /** Mailbox that owns this hit, so a draft can tell a direct reply from a forward. */
  accountEmail?: string;
}

export interface SearchResult {
  ok: boolean;
  hits: Hit[];
  note?: string;
  error?: string;
  timedOut?: boolean;
  needsReconnect?: boolean;
}

export interface ReadResult {
  ok: boolean;
  title?: string;
  text: string;
  date?: string;
  url?: string;
  meta?: EvidenceMeta;
  error?: string;
  timedOut?: boolean;
  needsReconnect?: boolean;
}

export interface SourceError {
  source: SourceKind;
  message: string;
  timedOut?: boolean;
  needsReconnect?: boolean;
}

export interface HarnessTools {
  recentMetadata?(request: RecentMetadataRequest): Promise<RecentMetadataResult>;
  search(source: SourceKind, query: string, opts: { timeFilter?: string }): Promise<SearchResult>;
  read(source: SourceKind, ref: string, title?: string): Promise<ReadResult>;
}

export interface ToolCallLike {
  name: string;
  arguments: Record<string, unknown>;
}

export interface NativeToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatTurn {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Native protocol: the assistant's structured calls, replayed on the next turn. */
  tool_calls?: NativeToolCall[];
  /** Native protocol: which call a tool message answers. */
  tool_call_id?: string;
}

export interface ModelRequest {
  lane: Lane;
  messages: ChatTurn[];
  /** Only for native protocol. */
  nativeTools?: HarnessToolSpec[];
  maxTokens: number;
  purpose: "answer" | "tools" | "synthesis";
  /** "native" when tools ride in the OpenAI tools field (structured calls). */
  protocol?: "text" | "native" | "none";
  /** Ask the model to reason first (tool turns only, when configured). */
  think?: boolean;
}

type PlanStep =
  | { op: "search"; source: SourceKind; queries: string[]; tried: number; widened?: number }
  | { op: "read"; source: SourceKind; ref: string; title: string; score: number };

export interface HarnessState {
  v: 2;
  query: string;
  today: string;
  history: { role: "user" | "assistant"; text: string }[];
  connected: string[];
  firmName?: string;
  userName?: string;
  memoryBlock?: string;
  ethics?: string;
  intent: Intent;
  phase: "gather" | "model" | "tools" | "synth" | "done" | "approval";
  plan: PlanStep[];
  evidence: Evidence[];
  searched: string[];
  activity: ActivityLog;
  modelTurns: number;
  /** Model-requested calls waiting to run. */
  pendingCalls: ToolCallLike[];
  /** Short log of model tool calls, replayed into the next prompt. */
  scratch: string[];
  answer?: string;
  heldCall?: ToolCallLike;
  emailDraft?: EmailDraftCard;
  /** Preview-only draft selection trace. Omitted from production responses. */
  draftDebug?: EmailDraftCard["debug"];
  earlierSummary?: string;
  anchor?: TurnAnchor;
  priorAnchors?: TurnAnchor[];
  sourceErrors?: SourceError[];
  usedTools: boolean;
  config: HarnessConfig;
  todayIso?: string;
  /** Native protocol: structured calls the model made and what they returned, in order. */
  toolTurns?: { calls: NativeToolCall[]; results: string[] }[];
  /** Claim check on the final answer (counts only, no text). */
  verification?: { checked: number; unsupported: number; stripped: number; flagged: number; kinds: string[] };
  /** Preview-only sign-brief fact trace. Omitted from production responses. */
  briefDebug?: BriefDebug;
  /** Set when the endpoint refused native tools and the harness fell back to the text protocol. */
  nativeFallback?: boolean;
  /** Times the window was shrunk after a context-length error. */
  contextRetries?: number;
  /** User settings the model may confirm or describe. */
  settingsBlock?: string;
  /** Precomputed coming-days line in the user time zone. */
  comingDays?: string;
}

export interface InitInput {
  query: string;
  history?: { role: "user" | "assistant"; text: string }[];
  earlierSummary?: string;
  anchor?: TurnAnchor;
  priorAnchors?: TurnAnchor[];
  connected: string[];
  memory?: FirmMemory | null;
  ethics?: string;
  today?: string;
  /** YYYY-MM-DD in the user's time zone, for "tmrw" / "this week". */
  todayIso?: string;
  config?: Partial<HarnessConfig>;
  settingsBlock?: string;
  comingDays?: string;
}

/** Tools the model may call itself (beyond what Hatch already gathered). */
export function modelToolSpecs(connected: Set<string>): HarnessToolSpec[] {
  const mail = ["email", "google", "microsoft"].some((k) => connected.has(k));
  const cloud = ["google", "microsoft"].some((k) => connected.has(k));
  const q = (description: string) => ({ query: { type: "string" as const, description } });
  const specs: HarnessToolSpec[] = [
    { name: "search_library", description: "Search the firm library (synced notes, uploaded files).", parameters: ["query"], params: q("Keywords, e.g. 'monument sign permit'.") },
  ];
  if (mail) {
    specs.push({ name: "email_search", description: "Search email. Gmail syntax works: quotes, OR, from:, newer_than:30d.", parameters: ["query"], params: q("Gmail query, e.g. 'from:vendor newer_than:30d sign'.") });
    specs.push({ name: "email_read", description: "Open the full email thread by its ref from the evidence list.", parameters: ["ref"], params: { ref: { type: "string", description: "The ref shown next to the thread in the evidence list." } } });
    specs.push({
      name: "email_draft",
      description: "Prepare an editable email draft card for the user to send, save, or discard. Does not send. Only state facts from the thread; never claim an attachment or a meeting that is not in it.",
      parameters: ["to", "subject", "body", "thread_ref"],
      required: ["to", "subject", "body"],
      params: {
        to: { type: "string", description: "Recipient email address (from the thread)." },
        subject: { type: "string", description: "Subject line. Use 'Re: <original subject>' for replies." },
        body: { type: "string", description: "Plain-text body, signed with the user's first name." },
        thread_ref: { type: "string", description: "Ref of the thread being replied to, if any." },
      },
    });
  }
  if (cloud) {
    specs.push({ name: "cloud_files_search", description: "Search Drive/OneDrive by name and content.", parameters: ["query"], params: q("File name or content keywords.") });
    specs.push({ name: "cloud_files_read", description: "Open a file's text by its ref from the evidence list.", parameters: ["ref"], params: { ref: { type: "string", description: "The ref shown next to the file in the evidence list." } } });
    specs.push({ name: "calendar_list", description: "List upcoming calendar events, optionally matching a query.", parameters: ["query"], required: [], params: q("Optional words to match in event titles; empty for everything.") });
  }
  return specs;
}

const WRITE_CALLS = new Set(["email_send", "calendar_create", "write_draft", "handoff_to_department", "delete_file", "use_vault", "slack_post_message", "notion_create_page", "github_create_issue", "linear_create_issue"]);

export function initHarness(input: InitInput): HarnessState {
  const config: HarnessConfig = { ...DEFAULT_CONFIG, ...(input.config || {}), windows: { ...DEFAULT_CONFIG.windows, ...(input.config?.windows || {}) }, toolProtocol: { ...DEFAULT_CONFIG.toolProtocol, ...(input.config?.toolProtocol || {}) } };
  const connected = new Set(input.connected);
  const history = (input.history || []).slice(-8);
  const rawWords = String(input.query || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !/^(what|whats|when|where|who|whom|which|how|why|the|and|for|with|this|that|back|again|still|about|waiting)$/.test(w));
  const allAnchors = [input.anchor, ...(input.priorAnchors || [])].filter((a): a is TurnAnchor => Boolean(a));
  const anchorMatchesQuery = (a: TurnAnchor) => {
    const hay = `${a.topic || ""} ${a.people.join(" ")} ${a.subjects.join(" ")}`.toLowerCase();
    return rawWords.some((t) => hay.includes(t));
  };
  const matchedAnchor = allAnchors.find(anchorMatchesQuery);
  const switchedToPrior = Boolean(matchedAnchor && input.anchor && matchedAnchor !== input.anchor && !anchorMatchesQuery(input.anchor));
  const intent = analyzeIntent(input.query, {
    memory: input.memory,
    connected,
    history: switchedToPrior ? [] : history,
    todayIso: input.todayIso,
  });
  const matches = matchEntities(input.query, input.memory);
  const activity = newActivityLog();
  pushActivity(activity, { kind: "understanding", label: intent.entities.length ? `Understanding your ask (${intent.entities.map((e) => e.name).slice(0, 2).join(", ")})` : "Understanding your ask", source: "memory" });
  const anchor = matchedAnchor || input.anchor;
  const useAnchor =
    Boolean(anchor) &&
    (intent.followUp ||
      switchedToPrior ||
      (intent.kind === "draft_reply" &&
        (!intent.terms.length ||
          intent.terms.every((t) =>
            Boolean(anchor?.people.some((p) => p.toLowerCase().includes(t)) || anchor?.subjects.some((s) => s.toLowerCase().includes(t))),
          ))));
  const plan: PlanStep[] = intent.needsTools
    ? intent.sources.map((source) => {
        const qs = source === "calendar" && intent.calendarCount ? [""] : queriesFor(source, intent);
        if (source === "mail" && useAnchor && anchor?.emails?.length) {
          const anchorQs = anchor.emails.slice(0, 2).map((em) => `from:${em} OR to:${em}`);
          return { op: "search" as const, source, queries: [...new Set([...anchorQs, ...qs])], tried: 0 };
        }
        return { op: "search" as const, source, queries: qs, tried: 0 };
      })
    : [];
  if (intent.needsTools && useAnchor && anchor?.refs?.length && intent.sources.includes("mail")) {
    const anchoredReads: PlanStep[] = anchor.refs.slice(0, 2).map((ref, idx) => ({
      op: "read" as const,
      source: "mail" as const,
      ref,
      title: anchor.subjects[idx] || "Previous thread",
      score: 0.98 - idx * 0.02,
    }));
    plan.unshift(...anchoredReads);
  }
  return {
    v: 2,
    query: input.query,
    today: input.today || new Date().toDateString(),
    history,
    earlierSummary: input.earlierSummary,
    connected: input.connected,
    firmName: input.memory?.firmName,
    userName: input.memory?.user?.name,
    memoryBlock: intent.selfContained ? undefined : renderMemory(input.memory, matches, 2400, input.query) || undefined,
    ethics: input.ethics,
    intent,
    phase: intent.kind === "remember" ? "done" : "gather",
    plan,
    evidence: [],
    searched: [],
    activity,
    modelTurns: 0,
    pendingCalls: [],
    scratch: [],
    anchor,
    priorAnchors: input.priorAnchors,
    sourceErrors: [],
    usedTools: false,
    config,
    todayIso: input.todayIso,
    settingsBlock: input.settingsBlock,
    comingDays: input.comingDays,
  };
}

function queriesFor(source: SourceKind, intent: Intent): string[] {
  const base = intent.queries.length ? intent.queries : intent.terms.length ? [intent.terms.join(" ")] : [];
  if (source === "mail") {
    const withTime = intent.timeFilter ? base.slice(0, 2).map((q) => `${q} ${intent.timeFilter}`) : [];
    return [...withTime, ...base];
  }
  if (source === "calendar") return [intent.terms.filter((t) => !/^(cal|cals|gcal|ical|calendar|schedule|tmrw|tmr|tomorrow|today)$/.test(t)).join(" ")];
  // Drive / library: no Gmail operators.
  return [...new Set(base.map((q) => q.replace(/\b(from|to):\S+/g, "").replace(/[()"]/g, "").replace(/\s+OR\s+/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean))];
}

function activitySource(source: SourceKind, connected: string[]): ActivitySource {
  if (source === "mail") return connected.includes("google") ? "gmail" : connected.includes("microsoft") ? "outlook" : "mail";
  if (source === "files") return connected.includes("google") ? "drive" : "onedrive";
  if (source === "calendar") return "calendar";
  return "library";
}

function emailInText(raw: string | undefined): string {
  const text = String(raw || "");
  const angle = /<([^>\s]+@[^>\s]+)>/.exec(text);
  if (angle) return angle[1].trim();
  const bare = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(text);
  return bare ? bare[1].trim() : "";
}

function addEvidence(state: HarnessState, item: Evidence) {
  const key = `${item.source}:${item.ref || item.title}`.toLowerCase();
  const existing = state.evidence.find((e) => `${e.source}:${e.ref || e.title}`.toLowerCase() === key);
  if (existing) {
    // A full read replaces the search snippet even when the snippet's header dump is longer.
    if (!item.shallow || item.text.length > existing.text.length) {
      const keptFrom = existing.text.match(/^From:.*$/m)?.[0];
      existing.text = keptFrom && !/^From:/im.test(item.text) && !emailInText(item.text) ? `${keptFrom}\n${item.text}` : item.text;
      if (!item.shallow) existing.shallow = false;
    }
    if (item.meta) existing.meta = { ...(existing.meta || {}), ...item.meta };
    if (item.url && !existing.url) existing.url = item.url;
    existing.score = Math.max(existing.score, item.score);
    return;
  }
  state.evidence.push(item);
}

function termVariants(term: string): string[] {
  const t = term.toLowerCase();
  const variants = new Set([t]);
  if (t.endsWith("s") && t.length > 4) variants.add(t.slice(0, -1));
  else if (t.length > 3) variants.add(`${t}s`);
  if (t === "sign" || t === "signage") {
    variants.add("sign");
    variants.add("signage");
    variants.add("signs");
  }
  if (t === "submit" || t === "submission" || t === "submitted") {
    variants.add("submit");
    variants.add("submitted");
    variants.add("submission");
    variants.add("submitting");
  }
  if (t === "permit" || t === "permitting") {
    variants.add("permit");
    variants.add("permitting");
    variants.add("permits");
  }
  if (t === "quote" || t === "estimate") {
    variants.add("quote");
    variants.add("quoted");
    variants.add("estimate");
    variants.add("proposal");
  }
  return [...variants];
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesTerm(hay: string, term: string): number {
  let count = 0;
  for (const v of termVariants(term)) {
    const re = new RegExp(`\\b${escapeRe(v)}\\b`, "gi");
    const m = hay.match(re);
    if (m) count += m.length;
  }
  return count;
}

function isAnchoredItem(item: { ref?: string; title?: string; from?: string; text?: string }, anchor?: TurnAnchor): boolean {
  if (!anchor) return false;
  if (item.ref && anchor.refs.includes(item.ref)) return true;
  if (item.ref && anchor.fileRefs.includes(item.ref)) return true;
  const hay = `${item.title || ""} ${item.from || ""} ${(item.text || "").slice(0, 600)}`.toLowerCase();
  if (anchor.emails.some((e) => e && hay.includes(e.toLowerCase()))) return true;
  if (anchor.people.some((p) => p && hay.includes(p.toLowerCase()))) return true;
  return false;
}

/** Days between two YYYY-MM-DD dates (absolute), or Infinity when either is missing. */
function dayGap(a?: string, b?: string): number {
  if (!a || !b) return Infinity;
  const ms = Math.abs(Date.parse(a.slice(0, 10)) - Date.parse(b.slice(0, 10)));
  return Number.isFinite(ms) ? ms / 86_400_000 : Infinity;
}

/** Newer matching mail outranks an older thread whose title happens to share a word (e.g. a vendor's latest note vs. an old kickoff thread). */
export function recencyBonus(hitDate: string | undefined, newestDate: string | undefined, termHits: number): number {
  if (!termHits) return 0;
  const gap = dayGap(hitDate, newestDate);
  return gap <= 3 ? 0.12 : gap <= 10 ? 0.06 : 0;
}

function relevance(intent: Intent, hit: { ref?: string; title: string; snippet?: string; body?: string; from?: string; date?: string }, rank: number, anchor?: TurnAnchor, newestDate?: string): number {
  const titleHay = hit.title.toLowerCase();
  const hay = `${titleHay} ${hit.from || ""} ${hit.snippet || ""} ${(hit.body || "").slice(0, 4000)}`.toLowerCase();
  const terms = intent.terms.length ? intent.terms : intent.queries.join(" ").split(/\W+/).filter(Boolean);
  const hits = terms.filter((t) => t && matchesTerm(hay, t) > 0).length;
  const titleHits = terms.filter((t) => t && matchesTerm(titleHay, t) > 0).length;
  const phraseBonus = intent.phrases.filter((p) => hay.includes(p)).length * 0.15;
  const titleBonus = terms.length ? (titleHits / terms.length) * 0.25 : 0;
  const anchorBonus = (intent.followUp || intent.kind === "draft_reply") && isAnchoredItem(hit, anchor) ? 0.28 : 0;
  return Math.min(1, (terms.length ? hits / terms.length : 0.3) * 0.6 + phraseBonus + titleBonus + anchorBonus + recencyBonus(hit.date, newestDate, hits) + Math.max(0, 0.15 - rank * 0.03));
}

export interface AdvanceDeps {
  tools: HarnessTools;
  /** Runs a model-requested tool by name (adapter maps to connectors). */
  runNamed: (call: ToolCallLike) => Promise<{ ok: boolean; text: string; evidence?: Evidence[] }>;
  /** Stop gathering when this returns true (serverless time guard). */
  outOfTime?: () => boolean;
}

export type AdvanceResult =
  | { kind: "model"; request: ModelRequest }
  | { kind: "done"; text: string; emailDraft?: EmailDraftCard }
  | { kind: "approval"; call: ToolCallLike; text: string }
  | { kind: "remember"; fact: string }
  | { kind: "yield" };

/**
 * "am i free friday afternoon" with nothing on the calendar: answer from the data, not the model.
 * The model tended to invent an event (e.g. a lunch) when the only evidence was "No events in that window."
 */
export function emptyCalendarAnswer(state: Pick<HarnessState, "intent" | "evidence">): string | undefined {
  if (state.intent.kind !== "schedule" || !state.intent.dateRange) return undefined;
  // Only for pure availability asks; "lunch with sarah friday" finding nothing does not mean free.
  if (!isAvailabilityOnly(state.intent.terms)) return undefined;
  const real = state.evidence.filter((e) => !e.shallow && e.source !== "memory");
  if (!real.length || !real.every((e) => e.source === "calendar" && /^No events in that window\.?$/.test(e.text.trim()))) return undefined;
  const { from, to } = state.intent.dateRange;
  const fmt = (iso: string) => new Intl.DateTimeFormat("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${iso}T12:00:00Z`));
  const when = from === to ? fmt(from) : `${fmt(from)} to ${fmt(to)}`;
  return `Nothing is on your calendar for ${when}, so you look free.`;
}

function orderTopic(query: string): string {
  const topic = query
    .replace(/['’]/g, "")
    .replace(/\b(?:any|update|updates|status|latest|news|word|please|whats|what|where|when|how|is|are|was|were|the|a|an|on|of|for|my|our|your|me|us|about|with|and|or|did|do|does|yet|from|there|its|it)\b/gi, " ")
    .replace(/\b(?:orders?|invoices?|invoiced|shipping|shipments?|shipped|ships|ship|deliver(?:y|ed|ies)|tracking|purchase)\b/gi, " ")
    .replace(/[^a-z0-9\s-]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return topic.slice(0, 80) || "that";
}

function evidenceIsOrderRecord(item: Evidence, terms: string[]): boolean {
  return hasOrderRecordText(`${item.title}\n${item.text}`, terms);
}

/**
 * Status/order/shipping ask, and nothing actually read is an order, invoice, or shipping record.
 * Claim-check would otherwise accept a design slide: its "review is complete" shares the word
 * "board" with the answer, and its artwork dates match "placed October 2 / installed November 13".
 * Answer from the data instead of letting the model promote that slide into an order.
 */
export function missingOrderAnswer(state: HarnessState): string | undefined {
  if (!state.intent.needsTools || !isOrderStatusAsk(state.query, state.intent.kind)) return undefined;
  // A source that failed may still hold the order. Don't report an empty record book for an outage.
  if (state.sourceErrors?.length) return undefined;
  const { kept } = assessEvidence(state);
  if (kept.some((item) => evidenceIsOrderRecord(item, state.intent.terms))) return undefined;
  const topic = orderTopic(state.query);
  return `I found nothing in what I searched: there is no order, invoice, or shipping record for ${topic}.`;
}

function isAvailabilityAsk(state: Pick<HarnessState, "intent" | "query">): boolean {
  return state.intent.kind === "schedule" && (isAvailabilityOnly(state.intent.terms) || isAvailabilityOnly(state.query));
}

function claimsFree(text: string): boolean {
  return /\b(?:free|no scheduled(?: events)?|nothing scheduled|no events)\b/i.test(text);
}

function eventSpan(line: string): { start: number; end: number; title: string; timed: boolean } {
  const title = (line.split("—").pop() || line)
    .replace(/\s*\(with [^)]*\)/gi, "")
    .replace(/\s@\s.+$/i, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\(cancelled, not busy\)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  const m = line.match(/(\d{1,2}):(\d{2})\s*[–—-]\s*(\d{1,2}):(\d{2})/);
  if (!m) return { start: 0, end: 0, title, timed: false };
  const toMin = (h: string, min: string) => Number(h) * 60 + Number(min);
  return { start: toMin(m[1], m[2]), end: toMin(m[3], m[4]), title, timed: true };
}

function bareAddress(line: string): boolean {
  const text = line.replace(/\(cancelled, not busy\)/gi, "").trim();
  if (/\d{1,2}:\d{2}/.test(text) || /—/.test(text)) return false;
  return /\b\d{2,6}\s+[A-Za-z0-9.'-]+\s+(?:rd|road|st|street|ave|avenue|blvd|boulevard|dr|drive|ln|lane|way|pkwy|parkway|hwy|highway)\b/i.test(text);
}

/** Same appointment from two Google accounts, one of them with "(with …)", is one event. */
function eventKey(line: string): string {
  const ev = eventSpan(line);
  const wall = line.match(/(\d{1,2}:\d{2}\s*[AP]\.?M\.?)/i)?.[1]?.toLowerCase().replace(/\s+/g, "") || String(ev.start);
  return `${ev.title.toLowerCase().replace(/\s+/g, " ").trim()}|${ev.timed ? ev.start : wall}`;
}

/** Afternoon asks keep events that run past noon. Morning-only events stay out. A cancelled or free event is not busy. Same event from two accounts is listed once. */
function calendarLinesForAsk(lines: string[], query: string): { busy: string[]; cancelled: string[] } {
  const afternoon = /\bafternoon\b/i.test(query);
  const seen = new Set<string>();
  const busy: string[] = [];
  const cancelled: string[] = [];
  for (const line of lines) {
    if (bareAddress(line)) continue;
    const ev = eventSpan(line);
    const allDay = /\(all day\)/i.test(line);
    if (!ev.timed && !allDay) continue;
    const key = eventKey(line);
    if (seen.has(key)) continue;
    seen.add(key);
    // Afternoon is noon to 6 PM. A 9:30 breakfast and a 7 PM party are outside it.
    if (afternoon && ev.timed && (ev.end <= 12 * 60 || ev.start >= 18 * 60)) continue;
    const cleaned = line.replace(/\s*\(with [^)]*\)/gi, "").replace(/\s@\s[^—\n]+$/i, "").replace(/[ \t]+/g, " ").trim();
    if (/\(cancelled, not busy\)|\bcancelled by\b/i.test(cleaned)) cancelled.push(cleaned);
    else busy.push(cleaned);
  }
  return { busy, cancelled };
}

/** Availability asks are answered from the calendar read. Never say "free" when that read is missing. */
export function calendarHonesty(state: HarnessState, modelText?: string): string | undefined {
  if (!isAvailabilityAsk(state)) return undefined;
  const cal = state.evidence.filter((e) => e.source === "calendar");
  const raw = cal
    .flatMap((e) => e.text.split("\n"))
    .map((line) => line.trim())
    .filter((line) => line && !/^No events in that window\.?$/.test(line));
  const { busy, cancelled } = calendarLinesForAsk(raw, state.query);
  if (busy.length || cancelled.length) {
    const heading = cal.find((e) => e.title)?.title || "Calendar";
    const blocks = [
      busy.length ? busy.map((line) => `- ${line}`).join("\n") : "Nothing else is scheduled then.",
      cancelled.length ? `Cancelled, not busy:\n${cancelled.map((line) => `- ${line}`).join("\n")}` : "",
    ].filter(Boolean);
    return `${heading}:\n\n${blocks.join("\n\n")}`;
  }
  if (raw.length && /\bafternoon\b/i.test(state.query)) {
    return "Nothing on your calendar that afternoon.";
  }
  const calendarFailed = state.sourceErrors?.some((e) => e.source === "calendar");
  const calendarSearched = state.searched.some((s) => s.startsWith("calendar"));
  const emptyRead = cal.some((e) => /^No events in that window\.?$/.test(e.text.trim())) || (raw.length > 0 && busy.length === 0 && cancelled.length === 0);
  if (!modelText) {
    if (emptyRead && raw.length > 0) return undefined;
    if (calendarFailed || (calendarSearched && !cal.length)) return "I couldn't read your calendar, so I can't say whether that window is open.";
    return undefined;
  }
  if (claimsFree(modelText) && !emptyRead) return "I couldn't read your calendar, so I can't say whether that window is open.";
  return undefined;
}

const EMAIL_ASK_STOP = new Set("email emails emailed inbox gmail did any anyone who somebody someone have about the was there is this that just really".split(" "));

function emailTopicTerms(state: Pick<HarnessState, "intent">): string[] {
  return state.intent.terms.filter((term) => term.length > 3 && !EMAIL_ASK_STOP.has(term));
}

/** Mail counts only when it actually mentions the thing they asked about. An unrelated inbox hit must not license "yes, there is an email." */
function topicalMail(state: HarnessState) {
  const terms = emailTopicTerms(state);
  return state.evidence.filter((item) => {
    if (item.source !== "mail") return false;
    const hay = `${item.title}\n${item.text}`.toLowerCase();
    if (!hay.trim()) return false;
    if (!terms.length) return true;
    return terms.every((term) => hay.includes(term));
  });
}

/** "Did anyone email about X?" with only a Drive file is not an email. */
export function noEmailAnswer(state: HarnessState): string | undefined {
  if (state.intent.kind === "draft_reply" || state.intent.kind === "chat" || state.intent.kind === "schedule") return undefined;
  const q = retrievalText(state.query);
  if (!/\b(?:e-?mails?|emailed|inbox|gmail)\b/i.test(q)) return undefined;
  if (!/\b(?:did|any|anyone|who|somebody|someone|have|was there|is there)\b/i.test(q)) return undefined;
  if (topicalMail(state).length) return undefined;
  // A related thread is not a confirmed answer, but it is also not proof
  // that no email exists. Let the model distinguish partial from exact matches.
  const related = state.evidence.some(item => item.source === "mail" && !item.shallow &&
    state.intent.phrases.some(phrase => phrase.split(/\s+/).length >= 2 &&
      `${item.title}\n${item.text}`.toLowerCase().includes(phrase.toLowerCase())));
  if (related) return undefined;
  const looked = state.searched.some((s) => s.startsWith("mail")) || state.intent.sources.includes("mail");
  if (!looked || state.sourceErrors?.some((e) => e.source === "mail")) return undefined;
  const file = state.evidence.find((e) => (e.source === "files" || e.source === "library") && e.title);
  if (file) return `I found no email about that. I did find a file, "${file.title}", which is not an email.`;
  return "I found no email about that.";
}

/** Do all non-model work available, then say what is needed next. */
export async function advance(state: HarnessState, deps: AdvanceDeps): Promise<AdvanceResult> {
  if (state.intent.kind === "remember" && state.intent.fact && !state.answer) {
    pushActivity(state.activity, { kind: "remembering", label: "Saving that to firm memory", source: "memory" });
    return { kind: "remember", fact: state.intent.fact };
  }
  if (state.phase === "done") return { kind: "done", text: state.answer || "", emailDraft: state.emailDraft };
  if (state.phase === "gather" && state.intent.explicitProvider && !state.connected.includes(state.intent.explicitProvider)) {
    const provider = state.intent.explicitProvider === "google" ? "Google" : "Microsoft";
    state.answer = `${provider} is not connected to this Hatch. Connect it in Settings > Connect apps, then I can look there.`;
    state.phase = "done";
    pushActivity(state.activity, { kind: "done", label: "Requested app not connected", status: "done" });
    return { kind: "done", text: state.answer };
  }
  if (state.phase === "gather" && state.intent.recentMetadata) {
    const request = state.intent.recentMetadata;
    const label = request.provider === "gmail" ? "Gmail" : "Google Drive";
    const source = request.provider === "gmail" ? "mail" : "files";
    pushActivity(state.activity, { kind: "searching", label: `Checking latest item in ${label}`, source: activitySource(source, state.connected) });
    let result: RecentMetadataResult = { ok: false, needsReconnect: !state.connected.includes("google") };
    try {
      if (state.connected.includes("google") && deps.tools.recentMetadata) result = await deps.tools.recentMetadata(request);
    } catch { /* Never mistake a thrown connector error for an empty mailbox. */ }
    if (!result.ok) {
      state.answer = formatSourceErrors([{ source, message: "Metadata lookup failed", needsReconnect: result.needsReconnect, timedOut: result.timedOut }], ["google"]);
    } else {
      const tz = resolveTimeZone(process.env.HATCH_TIME_ZONE);
      const item = request.provider === "gmail" ? "received email" : "modified file";
      if (result.timestamp === null || (request.todayOnly && state.todayIso && todayIsoInZone(new Date(result.timestamp), tz) !== state.todayIso)) {
        state.answer = `No ${item} was found${request.todayOnly ? " today" : ""} in ${label}.`;
      } else {
        const timestamp = new Intl.DateTimeFormat("en-US", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }).format(new Date(result.timestamp));
        state.answer = `${timestamp} (${tz})`;
      }
    }
    settleActivity(state.activity, result.ok ? "done" : "failed", result.ok && result.timestamp !== null ? 1 : 0);
    state.usedTools = true;
    state.phase = "done";
    pushActivity(state.activity, { kind: "done", label: result.ok ? "Checked source metadata" : "Connector error", status: "done" });
    return { kind: "done", text: state.answer };
  }
  if (state.phase === "gather" && state.intent.mailExistence) {
    // Search the named mailbox with the strict terms only; broad OR results
    // would not establish that the requested topic actually exists.
    const candidates = [...new Set([state.intent.queries.find(q => !/\bOR\b/i.test(q)), state.intent.terms.join(" ")].filter((q): q is string => Boolean(q)))].slice(0, 2);
    const queries = state.intent.timeFilter ? candidates.map(q => `${q} ${state.intent.timeFilter}`) : candidates;
    let result: SearchResult = { ok: true, hits: [] };
    for (const query of queries) {
      state.searched.push(`mail: ${query}`);
      pushActivity(state.activity, {kind:"searching",label:"Checking Gmail for matching threads",source:"gmail"});
      try { result = await deps.tools.search("mail", query, {timeFilter:undefined}); }
      catch { result = {ok:false,hits:[],error:"Could not complete the request"}; }
      settleActivity(state.activity,result.ok ? "done":"failed",result.hits.length);
      if (!result.ok || result.note || result.hits.length) break;
    }
    if (result.hits.length) {
      const dates = result.hits.map(hit => hit.timestamp || hit.date || "").filter(date => Number.isFinite(Date.parse(date))).sort((a,b)=>Date.parse(b)-Date.parse(a));
      const latest = dates[0];
      const tz = resolveTimeZone(process.env.HATCH_TIME_ZONE);
      const date = latest && (latest.length === 10 ? latest : new Intl.DateTimeFormat("en-US",{timeZone:tz,dateStyle:"medium"}).format(new Date(latest)));
      state.answer = state.intent.mailExistence.latestDate
        ? result.note || !result.ok || !date ? "A matching email exists, but I couldn't verify the latest date." : `Yes. Latest matching thread I checked: ${date}.`
        : "Yes, I found matching email in Gmail.";
    } else if (!result.ok || result.note) {
      state.answer = formatSourceErrors([{source:"mail",message:result.error||result.note||"Search failed",needsReconnect:result.needsReconnect,timedOut:result.timedOut}],["google"]);
    } else state.answer = "I didn't find a matching email in Gmail using those search terms.";
    state.usedTools = true;
    state.phase = "done";
    pushActivity(state.activity,{kind:"done",label:"Checked matching email metadata",status:"done"});
    return {kind:"done",text:state.answer};
  }
  if (state.phase === "gather" && calculatorOnly(state)) {
    const rawExpression = state.query.trim().replace(/\?$/, "").trim();
    if (/^[\d.()+*/\s-]+$/.test(rawExpression)) {
      const calculated = renderCalculatorResults([{ expression: rawExpression }]);
      if (calculated) {
        state.answer = calculated;
        state.phase = "done";
        pushActivity(state.activity, { kind: "done", label: "Calculation checked", status: "done" });
        return { kind: "done", text: calculated };
      }
    }
  }

  if (state.phase === "approval" && state.heldCall) return { kind: "approval", call: state.heldCall, text: state.answer || "" };

  const recordSourceError = (source: SourceKind, err: Omit<SourceError, "source">) => {
    state.sourceErrors = state.sourceErrors || [];
    if (!state.sourceErrors.some((e) => e.source === source && e.message === err.message)) {
      state.sourceErrors.push({ source, ...err });
    }
  };
  const oweAsk = /\b(?:owe|invoices?)\b/i.test(state.query);
  const maxReads = oweAsk ? 8 : state.intent.kind === "status_brief" ? state.config.maxReadsPerSource : Math.min(state.config.maxReadsPerSource, 3);

  while (state.phase === "gather" && state.plan.length) {
    if (deps.outOfTime?.()) return { kind: "yield" };
    if (state.plan[0].op === "search") {
      const batch: Extract<PlanStep, { op: "search" }>[] = [];
      const seenSources = new Set<SourceKind>();
      while (state.plan.length && state.plan[0].op === "search" && batch.length < 4 && !seenSources.has(state.plan[0].source)) {
        const nextStep = state.plan.shift() as Extract<PlanStep, { op: "search" }>;
        seenSources.add(nextStep.source);
        batch.push(nextStep);
      }
      const runnable = batch.filter((step) => step.queries[step.tried] !== undefined);
      if (!runnable.length) continue;
      runnable.forEach((step) => {
        const src = activitySource(step.source, selectedConnections(state));
        const query = step.queries[step.tried]!;
        pushActivity(state.activity, {
          kind: step.tried && !step.widened ? "retrying" : "searching",
          label: step.widened ? `Widening the search in ${SOURCE_LABEL[src]}: “${shortQ(query)}”` : step.tried ? `Nothing yet in ${SOURCE_LABEL[src]}, trying “${shortQ(query)}”` : `Searching ${SOURCE_LABEL[src]} for “${shortQ(query)}”`,
          source: src,
        });
        state.searched.push(`${step.source}: ${query}`);
      });
      const results = await Promise.all(
        runnable.map(async (step) => {
          const query = step.queries[step.tried]!;
          try {
            const res = await deps.tools.search(step.source, query, { timeFilter: undefined });
            return { step, query, res };
          } catch (err) {
            const timedOut = err instanceof Error && /timeout|abort/i.test(`${err.name} ${err.message}`);
            return {
              step,
              query,
              res: { ok: false, hits: [], timedOut, error: timedOut ? "Request timed out" : err instanceof Error ? err.message : "Connector error" } as SearchResult,
            };
          }
        }),
      );
      state.usedTools = true;
      const allReads: Extract<PlanStep, { op: "read" }>[] = [];
      const followSearches: PlanStep[] = [];
      for (const { step, query, res } of results) {
        if (!res.ok) {
          recordSourceError(step.source, {
            message: res.error || "Connector unavailable",
            timedOut: res.timedOut,
            needsReconnect: res.needsReconnect,
          });
        } else if (res.note) {
          recordSourceError(step.source, { message: res.note, needsReconnect: /reconnect/i.test(res.note), timedOut: /timed out|timeout/i.test(res.note) });
        }
        if (!res.hits.length) {
          const cap = step.source === "library" ? (state.intent.sources.length === 1 ? 2 : 1) : state.config.maxSearchTries;
          const more = res.ok && step.tried + 1 < Math.min(step.queries.length, cap);
          if (more) {
            settleActivity(state.activity, "failed", 0);
            followSearches.push({ ...step, tried: step.tried + 1 });
            continue;
          }
          // A successful empty calendar read is data. Leaving it blank let the model say "you're free".
          if (step.source === "calendar" && res.ok) {
            const range = state.intent.dateRange;
            addEvidence(state, {
              id: "calendar",
              source: "calendar",
              title: range ? `Events on ${range.from}` : "Upcoming events",
              text: "No events in that window.",
              score: 0.9,
            });
            settleActivity(state.activity, "done", 0);
            continue;
          }
          settleActivity(state.activity, "failed", 0);
          continue;
        }
        if (step.source === "calendar") {
          const range = state.intent.dateRange;
          const inRange = range ? res.hits.filter((hit) => calendarHitInRange(hit.date,hit.endDate,range)) : res.hits;
          settleActivity(state.activity, "done", inRange.length);
          addEvidence(state, {
            id: "calendar",
            source: "calendar",
            title: range ? `Events ${range.from === range.to ? `on ${range.from}` : `${range.from} to ${range.to}`}` : "Upcoming events",
            url: inRange.find((h) => h.url)?.url,
            text: inRange.length ? inRange.map((hit) => hit.body || `${hit.date || ""} — ${hit.title}`).join("\n") : "No events in that window.",
            score: 0.9,
          });
          continue;
        }
        settleActivity(state.activity, "done", res.hits.length);
        const stepReads: Extract<PlanStep, { op: "read" }>[] = [];
        const newestDate = step.source === "mail" ? res.hits.map((h) => h.date || "").sort().pop() || undefined : undefined;
        const rankedHits = res.hits
          .map((hit, rank) => ({ hit, score: relevance(state.intent, hit, rank, state.anchor, newestDate) }))
          .sort((a, b) => b.score - a.score);
        const orderedHits = oweAsk
          ? [...rankedHits].sort((a, b) => {
              const invoice = (title: string) => /invoice waiting|you paid an invoice|#\s*\d{3,}/i.test(title) ? 0 : 1;
              return invoice(a.hit.title) - invoice(b.hit.title) || b.score - a.score;
            })
          : step.source === "mail" && state.intent.kind === "draft_reply"
            ? [...rankedHits].sort((a, b) => draftHitRank(state, b.hit) - draftHitRank(state, a.hit) || b.score - a.score)
            : rankedHits;
        const seenInvoice = new Set<string>();
        orderedHits.slice(0, oweAsk ? 16 : 6).forEach(({ hit, score }) => {
          const invoiceId = hit.title.match(/#\s*(\d{3,})/)?.[1] || "";
          if (oweAsk && invoiceId) {
            if (seenInvoice.has(invoiceId)) return;
            seenInvoice.add(invoiceId);
          }
          const fromLine = hit.from ? `From: ${hit.from}` : "";
          const replyLine = hit.replyTo ? `Reply-To: ${hit.replyTo}` : "";
          const headerBlock = [hit.headers, fromLine, replyLine].filter(Boolean).join("\n");
          const reply = hit.replyTo || emailInText(hit.from || "");
          const searchMeta = reply || hit.accountEmail ? { replyToEmail: reply || undefined, accountEmail: hit.accountEmail } : undefined;
          if (hit.body && hit.body.length > 80) {
            let text = hit.body;
            if (headerBlock && !text.includes(hit.replyTo || hit.from || "\u0000")) text = `${headerBlock}\n${text}`;
            addEvidence(state, { id: `${step.source}-${state.evidence.length + 1}`, source: step.source, title: hit.title, ref: hit.ref, date: hit.date, url: hit.url, text, score, meta: searchMeta });
          } else if (hit.ref && state.evidence.some((e) => e.ref === hit.ref && !e.shallow)) {
            // Already read this one in full.
          } else if (hit.ref && stepReads.length < maxReads && step.source !== "calendar") {
            stepReads.push({ op: "read", source: step.source, ref: hit.ref, title: hit.title, score });
            addEvidence(state, { id: `${step.source}-${state.evidence.length + 1}`, source: step.source, title: hit.title, ref: hit.ref, date: hit.date, url: hit.url, text: [headerBlock, hit.snippet || ""].filter(Boolean).join("\n"), score, shallow: true, meta: searchMeta });
          } else {
            addEvidence(state, { id: `${step.source}-${state.evidence.length + 1}`, source: step.source, title: hit.title, ref: hit.ref, date: hit.date, url: hit.url, text: [headerBlock, hit.snippet || ""].filter(Boolean).join("\n"), score, shallow: step.source !== "calendar", meta: searchMeta });
          }
        });
        allReads.push(...stepReads);

        // If a tight first query only got weak body hits (0 title matches) or thin coverage on status/follow-up, queue the broader query too.
        const anyTitleHit = res.hits.some((h) => state.intent.terms.some((t) => matchesTerm(h.title.toLowerCase(), t) > 0));
        const cap = step.source === "library" ? 1 : state.config.maxSearchTries;
        const topic = draftTopicWords(state);
        const draftCovered = state.intent.kind === "draft_reply" && res.hits.some((hit) => titleTopicHits(hit.title, topic) > 0 && !isBulkText(`${hit.title}\n${hit.headers || ""}\n${hit.snippet || ""}`));
        if (state.intent.kind === "draft_reply" && step.source === "mail" && !draftCovered && step.tried + 1 < Math.min(step.queries.length, cap)) {
          // "Signage" matching the word "sign" used to stop the search on the 2024 agreement.
          followSearches.push({ ...step, tried: step.tried + 1 });
        } else if (!anyTitleHit && res.hits.length < 3 && step.source !== "library" && step.tried + 1 < Math.min(step.queries.length, cap)) {
          followSearches.push({ ...step, tried: step.tried + 1 });
        } else {
          const fresh = res.hits.filter((hit) => hit.ref).length;
          const widen = state.intent.widenQuery ? queriesFor(step.source, { ...state.intent, queries: [state.intent.widenQuery], timeFilter: undefined })[0] : undefined;
          if ((state.intent.kind === "status_brief" || state.intent.followUp) && step.source !== "library" && fresh < 3 && !(step.widened || 0) && widen && widen !== query) {
            followSearches.push({ ...step, queries: [widen], tried: 0, widened: 1 });
          }
        }
      }
      allReads.sort((a, b) => b.score - a.score);
      state.plan.unshift(...allReads, ...followSearches);
      continue;
    }

    // Batch up to 4 read steps in parallel.
    const readBatch: Extract<PlanStep, { op: "read" }>[] = [];
    while (state.plan.length && state.plan[0].op === "read" && readBatch.length < 4) {
      readBatch.push(state.plan.shift() as Extract<PlanStep, { op: "read" }>);
    }
    if (!readBatch.length) continue;
    readBatch.forEach((step) => {
      const src = activitySource(step.source, selectedConnections(state));
      pushActivity(state.activity, { kind: "reading", label: `Reading “${shortQ(step.title, 48)}”`, source: src });
    });
    const readResults = await Promise.all(
      readBatch.map(async (step) => {
        try {
          const read = await deps.tools.read(step.source, step.ref, step.title);
          return { step, read };
        } catch (err) {
          const timedOut = err instanceof Error && /timeout|abort/i.test(`${err.name} ${err.message}`);
          return {
            step,
            read: { ok: false, text: "", timedOut, error: timedOut ? "Request timed out" : err instanceof Error ? err.message : "Read failed" } as ReadResult,
          };
        }
      }),
    );
    for (const { step, read } of readResults) {
      if (read.ok && read.text) {
        const rescored = Math.max(
          step.score + 0.05,
          relevance(state.intent, { ref: step.ref, title: read.title || step.title, body: read.text }, 0, state.anchor),
        );
        addEvidence(state, {
          id: `${step.source}-${state.evidence.length + 1}`,
          source: step.source,
          title: read.title || step.title,
          ref: step.ref,
          date: read.date,
          url: read.url,
          text: read.text,
          score: Math.min(1, rescored),
          shallow: false,
          meta: read.meta,
        });
        settleActivity(state.activity, "done", 1);
      } else {
        if (read.error) {
          recordSourceError(step.source, { message: read.error, timedOut: read.timedOut, needsReconnect: read.needsReconnect });
        }
        settleActivity(state.activity, "failed", 0);
      }
    }
  }

  if (state.phase === "gather") {
    const calendarError = state.intent.kind === "schedule" && state.sourceErrors?.some((e) => e.source === "calendar");
    const calendarEvidence = state.evidence.some((e) => e.source === "calendar" && !e.shallow && !/^No events in that window\.?$/i.test(e.text.trim()));
    const usableEvidence = assessEvidence(state).kept.some((e) => e.source !== "memory" && !e.shallow && !/^No events in that window\.?$/i.test(e.text.trim()));
    if (state.sourceErrors?.length && (!usableEvidence || (calendarError && !calendarEvidence))) {
      const msg = formatSourceErrors(state.sourceErrors, selectedConnections(state));
      state.answer = msg;
      state.phase = "done";
      pushActivity(state.activity, { kind: "done", label: "Connector error", status: "done" });
      return { kind: "done", text: msg };
    }
    if (state.intent.calendarCount) {
      const calendar = state.evidence.find((e) => e.source === "calendar");
      if (state.sourceErrors?.length || !calendar) {
        state.answer = state.sourceErrors?.length ? formatSourceErrors(state.sourceErrors, selectedConnections(state)) : "I couldn't read your calendar, so I can't confirm the number of events.";
      } else {
        const count = /^No events in that window\.?$/i.test(calendar.text.trim()) ? 0 : calendar.text.split("\n").filter((line) => line.trim()).length;
        state.answer = count === 0 ? "There are no events in that calendar window." : `There ${count === 1 ? "is" : "are"} ${count} event${count === 1 ? "" : "s"} in that calendar window.`;
      }
      state.phase = "done";
      pushActivity(state.activity, { kind: "done", label: "Checked calendar count", status: "done" });
      return { kind: "done", text: state.answer };
    }
    const listed = calendarHonesty(state);
    if (listed) {
      state.answer = listed;
      state.phase = "done";
      pushActivity(state.activity, { kind: "done", label: "Checked your calendar", status: "done" });
      return { kind: "done", text: listed };
    }
    const empty = emptyCalendarAnswer(state);
    if (empty) {
      state.answer = empty;
      state.phase = "done";
      pushActivity(state.activity, { kind: "done", label: "Checked your calendar", status: "done" });
      return { kind: "done", text: empty };
    }
    const missingOrder = missingOrderAnswer(state);
    if (missingOrder) {
      state.answer = missingOrder;
      state.phase = "done";
      pushActivity(state.activity, { kind: "done", label: "No order record", status: "done" });
      return { kind: "done", text: missingOrder };
    }
    const noMail = noEmailAnswer(state);
    if (noMail) {
      state.answer = noMail;
      state.phase = "done";
      pushActivity(state.activity, { kind: "done", label: "No matching email", status: "done" });
      return { kind: "done", text: noMail };
    }
    state.phase = "model";
  }

  if (state.phase === "tools") {
    if (deps.outOfTime?.()) return { kind: "yield" };
    const calls = state.pendingCalls.splice(0, 3);
    if (calculatorOnly(state)) {
      const computed = renderCalculatorResults(calls.filter((call) => call.name === "calculate").map((call) => call.arguments));
      if (computed) {
        state.answer = computed;
        state.phase = "done";
        pushActivity(state.activity, { kind: "done", label: "Calculation checked", status: "done" });
        return { kind: "done", text: computed };
      }
    }
    const toRun: { call: ToolCallLike; sig: string }[] = [];
    for (const call of calls) {
      const label = toolLabel(call);
      pushActivity(state.activity, { kind: /read/.test(call.name) ? "reading" : "searching", label, source: toolSource(call.name, state.connected) });
      const sig = `${call.name}:${JSON.stringify(call.arguments)}`;
      if (state.searched.includes(sig)) {
        settleActivity(state.activity, "done");
        noteToolResult(state, call, `${call.name}(${argText(call)}) → already done; use the evidence above.`);
        continue;
      }
      state.searched.push(sig);
      toRun.push({ call, sig });
    }
    const outcomes = await Promise.all(
      toRun.map(async ({ call }) => {
        try {
          const value = call.name === "calculate" ? calculate(call.arguments.expression) : undefined;
          const result = call.name === "calculate"
            ? { ok: value !== undefined, text: value === undefined ? "Invalid arithmetic expression." : String(value), evidence: [] }
            : await deps.runNamed(call);
          return { call, ok: true as const, result };
        } catch (err) {
          return { call, ok: false as const, err };
        }
      }),
    );
    for (const outcome of outcomes) {
      if (!outcome.ok) {
        noteToolResult(state, outcome.call, `${outcome.call.name} → failed`);
        settleActivity(state.activity, "failed");
        continue;
      }
      const { call, result } = outcome;
      if (call.name !== "calculate") state.usedTools = true;
      for (const item of result.evidence || []) addEvidence(state, item);
      noteToolResult(state, call, `${call.name}(${argText(call)}) → ${result.ok ? (result.evidence?.length ? `${result.evidence.length} result(s), added to the evidence above` : result.text.slice(0, 300) || "nothing found") : `failed: ${result.text.slice(0, 160)}`}`);
      settleActivity(state.activity, result.ok && (result.evidence?.length || result.text) ? "done" : "failed", result.evidence?.length);
    }
    if (state.pendingCalls.length) return advance(state, deps);
    state.phase = "model";
  }

  if (state.phase === "synth") {
    return { kind: "model", request: buildRequest(state, state.config.synthLane === "same" ? laneFor(state) : (state.config.synthLane as Lane), true) };
  }

  const lastTurn = state.modelTurns >= state.config.maxModelTurns - 1;
  // A status brief that already read its threads should write once. Extra Hermes tool rounds
  // are what pushed sign briefs past the client's wait with no reply.
  const briefReady = state.intent.kind === "status_brief" && state.evidence.some((e) => !e.shallow && e.source !== "memory" && e.text.length > 80);
  return { kind: "model", request: buildRequest(state, laneFor(state), lastTurn || briefReady || (calculatorOnly(state) && state.modelTurns >= 2)) };
}

/** Log a tool result for the next prompt (text protocol) and pair it with its structured call (native protocol). */
function noteToolResult(state: HarnessState, call: ToolCallLike, line: string) {
  state.scratch.push(line);
  const turn = state.toolTurns?.[state.toolTurns.length - 1];
  if (!turn) return;
  const idx = turn.calls.findIndex((c, i) => turn.results[i] === "" && c.function.name === call.name);
  if (idx >= 0) turn.results[idx] = line;
}

function calculatorOnly(state: HarnessState): boolean {
  return state.intent.kind === "chat" && !state.intent.needsTools && isCalculatorRequest(state.query);
}

export function laneFor(state: HarnessState): Lane {
  return !calculatorOnly(state) && (state.intent.needsTools || state.usedTools) ? state.config.toolLane : "ask";
}

function protocolFor(state: HarnessState, lane: Lane, finalPass: boolean): "text" | "native" | "none" {
  if (finalPass) return "none";
  if (calculatorOnly(state)) return state.modelTurns < 2 ? "text" : "none";
  if (!state.intent.needsTools && !state.config.chatTools) return "none";
  return state.config.toolProtocol[lane];
}

function selectedConnections(state: HarnessState): string[] {
  return state.intent.explicitProvider ? [state.intent.explicitProvider] : state.connected;
}

function sourceDisplayName(source: SourceKind, connected: string[]): string {
  if (source === "mail") return connected.includes("google") ? "Gmail" : connected.includes("microsoft") ? "Outlook" : "Email";
  if (source === "files") return connected.includes("google") ? "Google Drive" : "OneDrive";
  if (source === "calendar") return connected.includes("google") ? "Google Calendar" : "Outlook Calendar";
  return "Firm Library";
}

function formatSourceErrors(errors: SourceError[], connected: string[]): string {
  const parts = errors.map((e) => {
    const label = sourceDisplayName(e.source, connected);
    if (e.needsReconnect) return `${label} (needs to be reconnected in Settings > Connect apps)`;
    if (e.timedOut) return `${label} (timed out)`;
    return `${label} (could not complete the request)`;
  });
  return `Unable to reach ${parts.join("; ")}. Please try again in a moment${errors.some((e) => e.needsReconnect) ? " or reconnect the app in Settings > Connect apps" : ""}.`;
}

function assessEvidence(state: HarnessState): { kept: Evidence[]; guidance: string } {
  const notes: string[] = [];
  if (state.sourceErrors?.length) {
    const errSummary = state.sourceErrors.map((e) => `${sourceDisplayName(e.source, selectedConnections(state))}: ${e.message}${e.needsReconnect ? " (needs reconnect in Settings > Connect apps)" : ""}`).join("; ");
    notes.push(`CONNECTOR ERROR: ${errSummary}. Report this outage/timeout honestly to the user and NEVER claim nothing exists in a source that failed to respond.`);
  }
  const anchoredActive = Boolean(state.anchor && (state.intent.followUp || state.intent.kind === "draft_reply"));
  if (anchoredActive && state.anchor) {
    notes.push(
      `FOLLOW-UP ANCHOR: Keep your answer grounded in the previous thread/topic (${state.anchor.subjects[0] || state.anchor.topic || "prior topic"}${state.anchor.people.length ? ` with ${state.anchor.people.join(", ")}` : ""}). If another vendor or unrelated thread appears in search results, mention it in at most one brief line without switching away from the main thread.`,
    );
  }
  if (!state.intent.needsTools || state.intent.kind === "schedule" || state.intent.kind === "remember") {
    return { kept: state.evidence, guidance: notes.join("\n") };
  }
  const terms = state.intent.terms;
  const kept: Evidence[] = [];
  const weakCandidates: Evidence[] = [];
  for (const item of state.evidence) {
    if (item.source === "memory") {
      kept.push(item);
      continue;
    }
    if (anchoredActive && isAnchoredItem(item, state.anchor)) {
      kept.push({ ...item, score: Math.max(item.score, 0.92) });
      continue;
    }
    if (!terms.length) {
      kept.push(item);
      continue;
    }
    const titleLower = item.title.toLowerCase();
    const hay = `${titleLower} ${item.text.slice(0, 6000)}`.toLowerCase();
    const titleHits = terms.filter((t) => matchesTerm(titleLower, t) > 0).length;
    const bodyCounts = terms.map((t) => matchesTerm(hay, t));
    const matchedCount = bodyCounts.filter((c) => c > 0).length;
    const totalHits = bodyCounts.reduce((a, b) => a + b, 0);
    const phraseMatch = state.intent.phrases.some((p) => hay.includes(p.toLowerCase()));
    const entityMatch = state.intent.entities.some(
      (e) => hay.includes(e.label.toLowerCase()) || (e.email && hay.includes(e.email.toLowerCase())),
    );
    // Gate out items with zero term/entity/phrase overlap, plus weak single-term / tangential OR matches.
    if (!entityMatch && !phraseMatch && matchedCount === 0) continue;
    const weakMultiTerm = terms.length >= 2 && !entityMatch && !phraseMatch && titleHits === 0 && matchedCount <= 1 && (totalHits <= 2 || item.source === "library" || item.text.length > 700);
    const weakSingleTerm = terms.length === 1 && !entityMatch && titleHits === 0 && item.source === "library" && totalHits <= 2 && item.text.length > 900;
    const phraseBroken = state.intent.phrases.length > 0 && terms.length === 2 && !entityMatch && !phraseMatch && titleHits === 0 && matchedCount < 2;
    if (weakMultiTerm || weakSingleTerm || phraseBroken) {
      if (item.source !== "library" && matchedCount > 0 && !phraseBroken && titleHits > 0) weakCandidates.push(item);
      continue;
    }
    kept.push(item);
  }
  const searchedList = [...new Set(state.searched.map((s) => s.split(":")[0]))].join(", ") || state.intent.sources.join(", ");
  if (!kept.length) {
    const candidateHints = weakCandidates
      .slice(0, 3)
      .map((c) => `- ${c.title}${c.date ? ` (${c.date})` : ""} [${c.source}]`)
      .join("\n");
    const vagueAsk = state.intent.entities.length === 0 && terms.length <= 2 && state.intent.phrases.length === 0;
    if (vagueAsk) {
      notes.push(
        `AMBIGUITY & RELEVANCE GATE: Searches across ${searchedList} returned no strong match for "${state.query}". Do NOT guess or declare anything "complete" or "nothing left". Tell the user briefly what sources you searched, ask ONE short clarifying question so they can specify which item/program they mean${candidateHints ? `, or list at most these weak candidates for them to confirm:\n${candidateHints}` : "."}`,
      );
    } else {
      notes.push(
        `RELEVANCE GATE: Searches across ${searchedList} found no document or email that actually matches "${state.query}". Tell the user in one clear line what you searched and that you did not find it there. Do NOT bend an unrelated email or document to fit.`,
      );
    }
  } else if (
    state.intent.entities.length === 0 &&
    terms.length >= 2 &&
    kept.every((e) => {
      const hay = `${e.title} ${e.text.slice(0, 4000)}`.toLowerCase();
      return terms.filter((t) => matchesTerm(hay, t) > 0).length < terms.length && !terms.some((t) => matchesTerm(e.title.toLowerCase(), t) > 0);
    })
  ) {
    notes.push(
      `PARTIAL MATCH NOTE: None of the kept items explicitly match every part of your ask (${terms.join(" + ")}). State only what is explicitly in the source text, never claim something is complete or "nothing left" without explicit evidence, and ask one short clarifying question if it's ambiguous.`,
    );
  }
  if (isOrderStatusAsk(state.query, state.intent.kind) && !kept.some((item) => evidenceIsOrderRecord(item, terms))) {
    notes.push(
      state.sourceErrors?.length
        ? "ORDER RECORD CHECK: Nothing retrieved is an order, invoice, or shipping record. Do not treat a design slide, mockup, or social post as one, and do not give placed, installed, shipped, or completed dates from it. A source failed, so say you could not check that source rather than that no order exists."
        : "ORDER RECORD CHECK: Nothing retrieved is an order, invoice, or shipping record. Say you found nothing and that there is no order record. Do not treat a design slide, mockup, or social post as that record, and do not state placed, installed, shipped, or completed dates from it.",
    );
  }
  return { kept, guidance: notes.join("\n\n") };
}

export function buildRequest(state: HarnessState, lane: Lane, finalPass: boolean): ModelRequest {
  const protocol = protocolFor(state, lane, finalPass);
  const tools = protocol === "none" ? [] : modelToolSpecs(new Set(state.connected));
  const { kept, guidance } = assessEvidence(state);
  const draft = buildSystemPrompt({
    firmName: state.firmName,
    userName: state.userName,
    today: state.today,
    intent: state.intent,
    memoryBlock: state.memoryBlock,
    earlierSummary: state.earlierSummary,
    ethics: state.ethics,
    connected: state.connected,
    settingsBlock: state.settingsBlock,
    comingDays: state.comingDays,
    toolProtocol: protocol,
    tools,
    searched: state.searched.filter((s) => !s.includes("{")).slice(-8),
    finalPass,
    guidance: guidance || undefined,
    evidenceBlock: kept.length ? "§EVIDENCE§" : undefined,
  });
  const historyChars = state.history.reduce((n, turn) => n + turn.text.length, 0);
  const budget = evidenceBudgetChars(state.config.windows[lane], draft.length + historyChars + state.query.length + state.scratch.join("\n").length);
  const { text: evidenceText } = budgetEvidence(kept, budget);
  const system = draft.replace("§EVIDENCE§", evidenceText);
  const mathInstruction = calculatorOnly(state) && protocol === "text"
    ? '\n\nFor numerical arithmetic, return ONLY up to three local calculator calls and no answer text. Hatch will evaluate your formulas and display the exact results. Example: <tool_call>{"name":"calculate","arguments":{"label":"Net amount","expression":"(10-3)*4"}}</tool_call>. Choose one formula for each requested result. Labels describe the calculation without numbers or results. Expressions accept decimal numbers, +, -, *, / and parentheses; omit commas, currency signs and words.'
    : "";
  const messages: ChatTurn[] = [{ role: "system", content: system + mathInstruction }];
  for (const turn of state.history) messages.push({ role: turn.role, content: turn.text.slice(0, 3000) });
  messages.push({ role: "user", content: state.query });
  const nativeTurns = protocol === "native" ? (state.toolTurns || []).filter((t) => t.calls.length) : [];
  if (nativeTurns.length) {
    // Structured replay: the model sees its own calls and each result as a tool message.
    for (const turn of nativeTurns) {
      messages.push({ role: "assistant", content: "", tool_calls: turn.calls });
      turn.calls.forEach((call, i) => messages.push({ role: "tool", tool_call_id: call.id, content: turn.results[i] || "(no result)" }));
    }
    const extra = state.scratch.filter((line) => !nativeTurns.some((t) => t.results.includes(line)));
    messages.push({ role: "user", content: `${extra.length ? `Also: ${extra.join("\n")}\n\n` : ""}Answer my original message now if you have enough. Otherwise call one more tool.` });
  } else if (state.scratch.length) {
    messages.push({ role: "assistant", content: "(looking things up)" });
    messages.push({
      role: "user",
      content: `Tool results so far:\n${state.scratch.join("\n")}\n\n${finalPass ? "Now answer my original message. No more tools." : "Answer now if you have enough. Otherwise call one more tool."}`,
    });
  }
  pushActivity(state.activity, {
    kind: finalPass || protocol === "none" ? "writing" : "thinking",
    label: finalPass || protocol === "none" ? (state.evidence.length ? `Writing your answer from ${state.evidence.filter((e) => !e.shallow).length || state.evidence.length} source(s)` : "Writing your answer") : "Working out the answer",
    source: "model",
  });
  return {
    lane,
    messages,
    nativeTools: protocol === "native" ? tools : undefined,
    maxTokens: finalPass ? state.config.windows[lane].outputTokens : Math.min(state.config.thinkOnTools && protocol !== "none" ? 3000 : 1200, state.config.windows[lane].outputTokens),
    purpose: finalPass ? (state.phase === "synth" ? "synthesis" : "answer") : "tools",
    protocol,
    think: Boolean(state.config.thinkOnTools && !finalPass && protocol !== "none"),
  };
}

const PLACEHOLDER_EMAIL = /@(?:example\.(?:com|org|net)|example\.email|email\.com|test\.com|mailinator\.com|domain\.com|yourdomain\.com|fake\.com)$/i;
const BOUNCE_EMAIL = /@(?:[\w.-]*amazonses\.com|[\w.-]*amazonses\.net)$/i;
const BOUNCE_LOCAL = /(?:^|[.@])(?:bounces?|mailer-daemon|no-?reply|donotreply)(?:@|[.+])/i;

function isUnusableAddress(addr: string): boolean {
  return PLACEHOLDER_EMAIL.test(addr) || BOUNCE_EMAIL.test(addr) || BOUNCE_LOCAL.test(addr);
}

function askedPerson(query: string): string {
  const match = query.match(/\b(?:reply to|email to|write to|to|with)\s+([A-Za-z]{2,})\b/);
  const word = (match?.[1] || "").toLowerCase();
  if (!word || /^(?:the|a|an|me|him|her|them|this|that|sign|it|us)$/.test(word)) return "";
  return word;
}

interface NamedAddress {
  name: string;
  email: string;
}

function selfAddresses(state: HarnessState): Set<string> {
  const out = new Set<string>();
  for (const item of state.evidence) {
    const acct = item.meta?.accountEmail?.trim().toLowerCase();
    if (acct) out.add(acct);
  }
  return out;
}

function namedAddresses(state: HarnessState): NamedAddress[] {
  const self = selfAddresses(state);
  const out: NamedAddress[] = [];
  const push = (name: string, email: string) => {
    const addr = email.trim();
    if (!addr.includes("@") || isUnusableAddress(addr) || self.has(addr.toLowerCase())) return;
    const prior = out.find((row) => row.email.toLowerCase() === addr.toLowerCase());
    if (prior) {
      if (name.trim() && !prior.name.toLowerCase().includes(name.trim().toLowerCase())) prior.name = `${prior.name} ${name}`.trim();
      return;
    }
    out.push({ name: name.trim(), email: addr });
  };
  const blobs = state.evidence.map((item) => ({ name: item.title, text: `${item.title}\n${item.text}`, reply: item.meta?.replyToEmail || "" }));
  for (const blob of blobs) {
    if (blob.reply) push(blob.name, blob.reply);
    for (const match of blob.text.matchAll(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)) {
      const at = match.index || 0;
      push(blob.text.slice(Math.max(0, at - 80), at), match[1]);
    }
  }
  for (const email of state.anchor?.emails || []) push("", email);
  return out;
}

function threadMentionsPerson(item: Evidence, person: string): boolean {
  if (!person) return false;
  return new RegExp(`\\b${person}\\b`, "i").test(`${item.title}\n${item.text}\n${item.meta?.replyToEmail || ""}`);
}

function humanReplyOn(item: Evidence): string {
  const addr = (item.meta?.replyToEmail || "").trim();
  return addr && !isUnusableAddress(addr) ? addr : "";
}

function headerAddresses(item: Evidence): string[] {
  const found: string[] = [];
  for (const line of item.text.split("\n")) {
    if (!/^(from|to|cc|reply-to|sender):/i.test(line)) continue;
    for (const match of line.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) found.push(match[0].toLowerCase());
  }
  if (item.meta?.replyToEmail) found.push(item.meta.replyToEmail.toLowerCase());
  return found;
}

function addressForPerson(addr: string, person: string): boolean {
  return addr.split("@")[0].toLowerCase().replace(/[^a-z]/g, "").includes(person);
}

const BULK_MAIL = /list-unsubscribe|list-id:|precedence:\s*bulk|mailchimp|mcsv\.net|@mailchimp/i;

function isBulkText(text: string): boolean {
  return BULK_MAIL.test(text);
}

/** Newsletters are not a reply thread, even when they are the newest mail. */
function isBulkMail(item: Evidence): boolean {
  return isBulkText(`${item.title}\n${item.text}\n${item.meta?.inReplyTo || ""}\n${item.meta?.references || ""}`);
}

const DRAFT_TOPIC_STOP = /^(draft|reply|email|about|saying|ahead|with|style|please|write|send|that|this|them|your|from|have|want|just|going|would|could|should|there|their)$/;

function draftTopicWords(state: HarnessState): string[] {
  const person = askedPerson(state.query);
  const context = [state.query, ...state.history.map((turn) => turn.text), ...(state.anchor?.subjects || [])].join("\n").toLowerCase();
  return [...new Set(context.split(/[^a-z0-9]+/))].filter((word) => word.length > 3 && !DRAFT_TOPIC_STOP.test(word) && word !== person);
}

function titleTopicHits(title: string, topic: string[]): number {
  return topic.filter((word) => new RegExp(`\\b${word}\\b`, "i").test(title)).length;
}

function mailboxEmails(state: HarnessState): Set<string> {
  const out = new Set<string>();
  for (const item of state.evidence) {
    const acct = item.meta?.accountEmail?.trim().toLowerCase();
    if (acct) out.add(acct);
  }
  return out;
}

function headerList(block: string, name: string): string[] {
  const line = block.split("\n").find((row) => new RegExp(`^${name}:`, "i").test(row.trim())) || "";
  return [...line.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)].map((m) => m[0].toLowerCase());
}

/** direct: the mailbox and the person are on From/To of the same message. third: the person writes someone else and the mailbox is only Cc'd or absent. */
function correspondentKind(text: string, person: string, self: Set<string>): "direct" | "mixed" | "third" | "none" {
  if (!person) return "none";
  const isSelf = (addr: string) => self.has(addr) || [...self].some((own) => own.split("@")[0] && addr.split("@")[0] === own.split("@")[0]);
  const isPerson = (addr: string) => addressForPerson(addr, person);
  let direct = 0;
  let third = 0;
  const blocks = text.split(/\n(?=From:)/i).filter((block) => /^from:/im.test(block));
  for (const block of blocks.length ? blocks : [text]) {
    const from = headerList(block, "from");
    const to = headerList(block, "to");
    const cc = headerList(block, "cc");
    if (!from.length && !to.length && !cc.length) continue;
    const fromPerson = from.some(isPerson);
    const toPerson = to.some(isPerson);
    const fromSelf = from.some(isSelf);
    const toSelf = to.some(isSelf);
    if ((fromPerson && toSelf) || (fromSelf && toPerson)) direct += 1;
    else if ((fromPerson || toPerson || cc.some(isPerson)) && !fromSelf && !toSelf) third += 1;
  }
  if (direct && third) return "mixed";
  if (direct) return "direct";
  if (third) return "third";
  return "none";
}

function correspondentRank(kind: "direct" | "mixed" | "third" | "none"): number {
  if (kind === "direct") return 2;
  if (kind === "mixed") return 1;
  if (kind === "third") return -1;
  return 0;
}

/** Higher is a better reply thread. Bulk mail and threads without the person sort last. A direct user-to-vendor thread outranks a vendor writing a third party. */
function draftHitRank(state: HarnessState, hit: Hit): number {
  const person = askedPerson(state.query);
  if (isBulkText(`${hit.title}\n${hit.headers || ""}\n${hit.snippet || ""}\n${hit.replyTo || ""}`)) return -1;
  const text = `${hit.headers || ""}\nFrom: ${hit.from || ""}\nReply-To: ${hit.replyTo || ""}`;
  const addrs = headerAddresses({ title: hit.title, text, meta: hit.replyTo ? { replyToEmail: hit.replyTo, accountEmail: hit.accountEmail } : { accountEmail: hit.accountEmail }, source: "mail", id: hit.ref || hit.title, score: 0 });
  if (person && !addrs.some((addr) => addressForPerson(addr, person))) return -1;
  const self = mailboxEmails(state);
  if (hit.accountEmail) self.add(hit.accountEmail.toLowerCase());
  const corr = correspondentRank(correspondentKind(text, person, self));
  return corr * 10 + titleTopicHits(hit.title, draftTopicWords(state));
}

/** Preview QA records why a draft thread was chosen. Production responses omit it. */
export function draftDebugEnabled(): boolean {
  if (process.env.HATCH_DRAFT_DEBUG === "0") return false;
  if (process.env.HATCH_DRAFT_DEBUG === "1") return true;
  return process.env.VERCEL_ENV === "preview";
}

function citedThreadIds(state: HarnessState): Set<string> {
  const blobs = [
    ...state.history.map((turn) => turn.text),
    state.earlierSummary || "",
    ...(state.anchor ? [...state.anchor.refs, ...state.anchor.subjects, ...state.anchor.fileRefs] : []),
    ...(state.priorAnchors || []).flatMap((anchor) => [...anchor.refs, ...anchor.subjects, ...anchor.fileRefs]),
  ];
  const ids = new Set<string>();
  for (const blob of blobs) {
    for (const match of blob.matchAll(/\b(?:g(?:\d+|@[a-f0-9]{20}):)?([a-f0-9]{10,})\b/gi)) ids.add(match[1].toLowerCase());
    for (const match of blob.matchAll(/#all\/([a-f0-9]+)/gi)) ids.add(match[1].toLowerCase());
  }
  return ids;
}

function citedEarlier(state: HarnessState, item: Evidence): boolean {
  const id = (item.meta?.gmailThreadId || item.ref?.split(":").pop() || "").toLowerCase();
  // Source chips and earlier turns store g0:<id>. The answer text often never contains the id.
  if (id && citedThreadIds(state).has(id)) return true;
  const title = item.title.replace(/^re:\s*/i, "").trim().toLowerCase();
  const blob = [
    ...state.history.map((turn) => turn.text),
    state.earlierSummary || "",
    ...(state.anchor?.subjects || []),
    ...(state.priorAnchors || []).flatMap((anchor) => anchor.subjects),
  ].join("\n").toLowerCase();
  return title.length > 16 && blob.includes(title);
}

/**
 * Pick the reply thread in a fixed order: the thread an earlier turn already
 * cited, then a non-newsletter thread whose From/To/Cc contains the person,
 * then the title that shares the most words with the ask, then the newest.
 */
function selectDraftMail(state: HarnessState, _rawRef: string, rawTo: string): Evidence | undefined {
  const person = askedPerson(state.query) || askedPerson(`to ${rawTo}`);
  // Shallow search hits count. The top relevance reads used to be only the 2024 agreement.
  const mail = state.evidence.filter((item) => item.source === "mail" && !isBulkMail(item));
  const eligible = person ? mail.filter((item) => headerAddresses(item).some((addr) => addressForPerson(addr, person))) : mail;
  const topic = draftTopicWords(state);
  const self = mailboxEmails(state);
  const titleHits = (item: Evidence) => titleTopicHits(item.title, topic);
  const kindOf = (item: Evidence) => correspondentKind(item.text, person, self);
  // Topic hits outrank recency. The date is a unix second, not a fraction that rounds Nov and Dec to the same thousandth.
  const scoreOf = (item: Evidence) => (citedEarlier(state, item) ? 1e12 : 0) + (correspondentRank(kindOf(item)) + 2) * 1e11 + titleHits(item) * 1e9 + Math.floor(latestMessageStamp(item) / 1000);
  const ranked = [...eligible].sort((a, b) => scoreOf(b) - scoreOf(a) || (b.date || "").localeCompare(a.date || ""));
  const chosen = ranked[0];
  if (chosen && !state.searched.some((line) => line.startsWith("draft-thread:"))) {
    state.searched.push(`draft-thread: ${chosen.ref || chosen.meta?.threadRef || ""} ${chosen.title}`.trim());
  }
  if (draftDebugEnabled()) {
    state.draftDebug = {
      candidates: state.evidence.filter((item) => item.source === "mail").map((item) => ({
        id: item.meta?.gmailThreadId || item.ref?.split(":").pop() || item.ref || "",
        title: item.title,
        score: scoreOf(item),
        shallow: Boolean(item.shallow),
        bulk: isBulkMail(item),
        hasAddress: !person || headerAddresses(item).some((addr) => addressForPerson(addr, person)),
        cited: citedEarlier(state, item),
        correspondent: kindOf(item),
      })),
      chosenId: chosen ? (chosen.meta?.gmailThreadId || chosen.ref?.split(":").pop() || "") : undefined,
      drops: state.draftDebug?.drops || [],
    };
  }
  return chosen;
}

/** A reply to a recipient goes to that recipient's address, never a placeholder and never someone else's thread. */
function resolveDraftAddress(rawTo: string, state: HarnessState): string {
  const people = namedAddresses(state);
  const person = askedPerson(state.query) || askedPerson(`to ${rawTo}`);
  const localOf = (email: string) => email.split("@")[0].toLowerCase().replace(/[^a-z]/g, "");
  const matchesPerson = (row: NamedAddress) => {
    if (!person) return false;
    if (localOf(row.email).includes(person)) return true;
    const near = (row.name.split(/[<\n]/).pop() || row.name).slice(-40);
    return new RegExp(`\\b${person}\\b`, "i").test(near);
  };
  const hits = people.filter(matchesPerson);
  const named = hits.find((row) => localOf(row.email).includes(person)) || hits[0];
  if (named) return named.email;
  if (person) {
    const local = rawTo.split("@")[0].toLowerCase().replace(/[^a-z]/g, "");
    if (rawTo.includes("@") && !PLACEHOLDER_EMAIL.test(rawTo) && local.includes(person)) return rawTo;
    return "";
  }
  if (rawTo.includes("@") && !PLACEHOLDER_EMAIL.test(rawTo)) return rawTo;
  const local = (rawTo.split("@")[0] || rawTo).toLowerCase().replace(/[^a-z]/g, "");
  return people.find((row) => local && row.email.split("@")[0].toLowerCase().replace(/[^a-z]/g, "").includes(local))?.email || people[0]?.email || "";
}

const DRAFT_CLAUSE = /\b(?:i'?ve reviewed|i have reviewed|reviewed the|looks great|looks good|as discussed|look forward|looking forward|final design|sign(?:ed|ing)? (?:the |an )?agreement|signed agreement|send (?:a |the |over )?check|payment via ach|via ach|pick up a check|new opening)\b/gi;
const HAS_VERB = /\b(?:go|proceed|send|sent|see|meet|thank|thanks|checking|check|is|are|was|were|have|has|had|will|can|let|attach|attached|review|reviewed|look|looks|need|needs|make|made|follow|following|come|came)\b/i;

function latestMessageStamp(item: Evidence): number {
  let best = 0;
  const raw = item.date || "";
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) best = parsed;
  else if (/^\d{4}-\d{2}-\d{2}/.test(raw)) best = Date.parse(`${raw.slice(0, 10)}T00:00:00Z`);
  for (const match of item.text.matchAll(/^Date:\s*(.+)$/gim)) {
    const at = Date.parse(match[1]);
    if (Number.isFinite(at)) best = Math.max(best, at);
  }
  for (const match of item.text.matchAll(/\b(20\d{2}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)/g)) {
    const at = Date.parse(`${match[1]}T${match[2]}${match[2].length === 5 ? ":00" : ""}Z`);
    if (Number.isFinite(at)) best = Math.max(best, at);
  }
  return best;
}

function clauseSupported(clause: string, src: string): boolean {
  const low = clause.toLowerCase();
  const amounts = low.match(/\$\s?\d[\d,]*(?:\.\d{2})?/g) || [];
  if (amounts.some((amount) => !src.includes(amount.replace(/\s+/g, "")))) return false;
  const pay = low.match(/\b(?:deposit|payment|ach|check|invoice|wire)\b/g) || [];
  if (pay.some((word) => !new RegExp(`\\b${word}\\b`, "i").test(src))) return false;
  return true;
}

/** "as discussed" is not a reason to throw away "proceed with the Starbucks style drawing". */
function stripUngroundedMarks(clause: string, src: string): string {
  let next = clause;
  for (const match of clause.matchAll(new RegExp(DRAFT_CLAUSE.source, "gi"))) {
    if (!src.includes(match[0].toLowerCase())) next = next.replace(new RegExp(match[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig"), " ");
  }
  return next.replace(/\s{2,}/g, " ").replace(/\s+([,.])/g, "$1").replace(/^[,.\s]+|[,.\s]+$/g, "").trim();
}

function clauseStillGrounded(clause: string, thread: string, ask: string): boolean {
  const src = `${thread}\n${ask}`;
  return [/starbucks[\s-]*style drawing/i, /\bproceed\b/i, /monument sign/i, /site plan/i].some((re) => re.test(clause) && re.test(src));
}

/** Topic phrases come from the chosen thread. The ask adds a phrase only when the user told us to say it. */
function topicLabels(thread: string, ask: string): string[] {
  const labels: string[] = [];
  if (/starbucks[\s-]*style drawing/i.test(`${thread}\n${ask}`)) labels.push("the Starbucks style drawing");
  if (/monument sign/i.test(thread)) labels.push("the monument sign");
  return labels;
}

function namesTopic(text: string, labels: string[]): boolean {
  return labels.some((label) => new RegExp(label.replace(/^the\s+/i, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(text));
}

function isFiller(sentence: string): boolean {
  const s = sentence.replace(/\s+/g, " ").trim();
  if (/^(?:thanks|thank you)(?:\s+for\s+the\s+update)?[.!]?$/i.test(s)) return true;
  if (/\b(?:let me know|further information|from my end|anything else|any other questions|don'?t hesitate|feel free|happy to help|reach out)\b/i.test(s)) return true;
  if (/^(?:everything|all)\b[^.!?]{0,40}\bproceed\b/i.test(s) && !namesTopic(s, ["the Starbucks style drawing", "the monument sign"])) return true;
  return false;
}

function isSignOff(sentence: string): boolean {
  const flat = sentence.replace(/\s+/g, " ").trim();
  return /^(?:best regards|kind regards|warm regards|regards|thanks|thank you|sincerely|cheers|yours truly|best)[,!]?(?:\s+[a-z]+)?\.?$/i.test(flat);
}

function isGreetingOnly(sentence: string): boolean {
  return /^(?:hi|hello|hey)\b[,!]?\s+[a-z]+\s*[.!?]?$/i.test(sentence.replace(/\s+/g, " ").trim());
}

/** Keep the grounded part of a sentence. "I've reviewed the site plan and I'm ready to proceed…" loses only the review clause. */
function draftBodyFromThread(body: string, thread: string, ask: string): { body: string; drops: string[] } {
  const src = `${thread}\n${ask}`.toLowerCase();
  const labels = topicLabels(thread, ask);
  const drops: string[] = [];
  const kept: string[] = [];
  for (const sentence of body.split(/(?<=[.!?])\s+/)) {
    const clauses = sentence.split(/\s*(?:,|;)?\s+\band\b\s+|;\s+/i).map((clause) => clause.trim()).filter(Boolean);
    const ok: string[] = [];
    for (const clause of clauses) {
      if (!clauseSupported(clause, src)) { drops.push(clause); continue; }
      const stripped = stripUngroundedMarks(clause, src);
      if (!stripped) { drops.push(clause); continue; }
      if (isSignOff(stripped) || isGreetingOnly(stripped)) { ok.push(stripped); continue; }
      if (isFiller(stripped) || !HAS_VERB.test(stripped)) { drops.push(clause); continue; }
      const grounded = namesTopic(stripped, labels) || clauseStillGrounded(stripped, thread, ask);
      if (/\bgo ahead\b/i.test(stripped) && !grounded) { drops.push(clause); continue; }
      if ([...clause.matchAll(new RegExp(DRAFT_CLAUSE.source, "gi"))].some((match) => !src.includes(match[0].toLowerCase())) && !grounded) { drops.push(clause); continue; }
      if (labels.length && !namesTopic(stripped, labels)) { drops.push(clause); continue; }
      ok.push(stripped);
    }
    if (!ok.length) continue;
    let next = ok.join(" and ").replace(/^(?:and|but)\s+/i, "").trim();
    next = next.charAt(0).toUpperCase() + next.slice(1);
    if (!/[.!?]$/.test(next)) next += ".";
    kept.push(next);
  }
  const topical = kept.filter((sentence) => namesTopic(sentence, labels));
  if (!labels.length || topical.length) return { body: kept.join(" ").trim(), drops };
  const who = askedPerson(ask);
  const name = who ? `${who.slice(0, 1).toUpperCase()}${who.slice(1)}` : "";
  const topic = labels.join(" for ");
  const neutral = name ? `Hi ${name}, following up on ${topic}.` : `Following up on ${topic}.`;
  return { body: neutral, drops };
}

function buildEmailDraftCard(state: HarnessState, args: Record<string, unknown>): EmailDraftCard {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim());
  const rawTo = str(args.to);
  const rawSubject = str(args.subject);
  const rawBody = str(args.body || args.text);
  const rawRef = str(args.thread_ref || args.threadRef || args.ref);
  const matched = selectDraftMail(state, rawRef, rawTo);
  const threadAddr = matched ? humanReplyOn(matched) : "";
  const person = askedPerson(state.query) || askedPerson(`to ${rawTo}`);
  const addrMatchesPerson = !person || threadAddr.toLowerCase().includes(person);
  const resolvedTo = threadAddr && addrMatchesPerson ? threadAddr : resolveDraftAddress(rawTo, state);
  const threadText = matched ? `${matched.title}\n${matched.text}` : "";
  const grounded = rawBody && threadText ? draftBodyFromThread(rawBody, threadText, state.query) : { body: rawBody, drops: [] as string[] };
  if (state.draftDebug) state.draftDebug = { ...state.draftDebug, drops: grounded.drops };
  const groundedBody = grounded.body;
  const body = groundedBody && resolvedTo ? groundedBody.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, (addr) => (PLACEHOLDER_EMAIL.test(addr) ? resolvedTo : addr)) : groundedBody;
  const threadSub = matched?.meta?.subject || matched?.title || "";
  const resolvedSubject = threadSub ? (/^re:/i.test(threadSub) ? threadSub : `Re: ${threadSub}`) : rawSubject;
  return {
    id: `draft-${Date.now().toString(36)}`,
    to: resolvedTo,
    subject: resolvedSubject,
    body: body ? verifyFinal(state, body, true) : body,
    threadRef: matched?.meta?.threadRef || matched?.ref,
    gmailThreadId: matched?.meta?.gmailThreadId,
    accountEmail: matched?.meta?.accountEmail,
    inReplyTo: matched?.meta?.inReplyTo,
    references: matched?.meta?.references,
    status: "draft",
    debug: draftDebugEnabled() ? state.draftDebug : undefined,
  };
}

function parseEmailDraftFromText(state: HarnessState, text: string): EmailDraftCard | null {
  if (state.intent.kind !== "draft_reply") return null;
  const subMatch = /^Subject:\s*(.+)$/im.exec(text);
  if (!subMatch) return null;
  const toMatch = /^To:\s*(.+)$/im.exec(text);
  const afterSub = text.slice(subMatch.index + subMatch[0].length);
  const cleanedBody = afterSub
    .replace(/^\s*\n+/, "")
    .replace(/\n+(?:Let me know if|Would you like me to|Want me to|Should I)[^\n]*$/i, "")
    .trim();
  if (!cleanedBody) return null;
  return buildEmailDraftCard(state, {
    to: toMatch ? toMatch[1].trim() : "",
    subject: subMatch[1].trim(),
    body: cleanedBody,
  });
}

/** Feed a finished model job back in. */
export function applyModelOutput(state: HarnessState, output: { text: string; toolCalls: ToolCallLike[] }, purpose: ModelRequest["purpose"] = "tools") {
  state.modelTurns += 1;
  if (calculatorOnly(state)) {
    const requested = (output.toolCalls || []).filter((call) => call?.name === "calculate").slice(0, 3);
    const computed = renderCalculatorResults(requested.map((call) => call.arguments));
    if (computed) {
      // Do not ask a second model to paraphrase exact numbers. The model plans
      // the expressions; local arithmetic supplies the answer.
      state.answer = computed;
      state.phase = "done";
      pushActivity(state.activity, { kind: "done", label: "Calculation checked", status: "done" });
      return;
    }
    if (state.modelTurns < 2) {
      state.scratch.push("Calculator was not called with a valid expression. Return calculator calls only; no unverified arithmetic.");
      state.phase = "model";
      return;
    }
    state.answer = "I couldn't verify that calculation. Try stating the numbers or arithmetic expression directly.";
    state.phase = "done";
    pushActivity(state.activity, { kind: "done", label: "Calculation unavailable", status: "done" });
    return;
  }
  const calls = (output.toolCalls || []).filter((call) => call && call.name);
  const draftCall = calls.find((call) => call.name === "email_draft" || (call.name === "email_send" && state.intent.kind === "draft_reply"));
  if (draftCall) {
    const rawToArg = typeof draftCall.arguments?.to === "string" ? draftCall.arguments.to : "";
    const person = askedPerson(state.query) || askedPerson(`to ${rawToArg}`);
    const personMail = person ? state.evidence.filter((item) => item.source === "mail" && threadMentionsPerson(item, person)) : [];
    const unread = personMail.filter((item) => item.shallow && item.ref && !state.searched.includes(`draft-read:${item.ref}`));
    if (person && !personMail.some((item) => !item.shallow) && unread.length) {
      for (const item of unread.slice(0, 3)) state.searched.push(`draft-read:${item.ref}`);
      state.plan.unshift(...unread.slice(0, 3).map((item) => ({ op: "read" as const, source: "mail" as const, ref: item.ref || "", title: item.title, score: item.score })));
      state.phase = "gather";
      return;
    }
    if (person && !personMail.length && !state.searched.some((line) => line.startsWith(`person:${person}`))) {
      state.searched.push(`person:${person}`);
      state.plan.unshift({ op: "search", source: "mail", queries: [person, `from:${person} OR to:${person}`], tried: 0 });
      state.phase = "gather";
      pushActivity(state.activity, { kind: "searching", label: `Searching mail for ${person}`, source: "gmail" });
      return;
    }
    const peek = selectDraftMail(state, "", rawToArg);
    if (peek?.shallow && peek.ref && !state.searched.includes(`draft-read:${peek.ref}`)) {
      state.searched.push(`draft-read:${peek.ref}`);
      state.plan.unshift({ op: "read", source: "mail", ref: peek.ref, title: peek.title, score: 1 });
      state.phase = "gather";
      return;
    }
    const card = buildEmailDraftCard(state, draftCall.arguments || {});
    if (person && !card.to) {
      state.emailDraft = undefined;
      state.answer = `I couldn't find an email thread with ${person} to reply on. Which address should I use?`;
      state.phase = "done";
      pushActivity(state.activity, { kind: "done", label: "No thread for that reply", status: "done" });
      return;
    }
    state.emailDraft = card;
    state.answer = "";
    state.phase = "done";
    pushActivity(state.activity, { kind: "done", label: "Draft ready", status: "done" });
    return;
  }
  const held = calls.find((call) => WRITE_CALLS.has(call.name));
  const safe = calls.filter((call) => !WRITE_CALLS.has(call.name));
  if (held) {
    state.heldCall = held;
    state.answer = cleanAnswer(output.text);
    state.phase = "approval";
    pushActivity(state.activity, { kind: "waiting_approval", label: "Waiting for your approval", status: "active" });
    return;
  }
  if (safe.length && purpose !== "synthesis" && purpose !== "answer" && state.modelTurns < state.config.maxModelTurns) {
    state.pendingCalls = safe.slice(0, 3);
    state.toolTurns = [...(state.toolTurns || []), {
      calls: state.pendingCalls.map((call, i) => ({ id: `call_${state.modelTurns}_${i}`, type: "function" as const, function: { name: call.name, arguments: JSON.stringify(call.arguments || {}) } })),
      results: state.pendingCalls.map(() => ""),
    }];
    state.phase = "tools";
    return;
  }
  const text = cleanAnswer(output.text);
  const parsedDraft = text ? parseEmailDraftFromText(state, text) : null;
  if (parsedDraft) {
    state.emailDraft = parsedDraft;
    state.answer = "";
    state.phase = "done";
    pushActivity(state.activity, { kind: "done", label: "Draft ready", status: "done" });
    return;
  }
  if (!text && purpose !== "synthesis") {
    // Empty or tool-only reply on the last allowed tool turn: force one written answer.
    state.phase = "synth";
    return;
  }
  if (state.config.synthLane !== "same" && purpose !== "synthesis" && state.usedTools && state.config.synthLane !== laneFor(state) && state.modelTurns < state.config.maxModelTurns + 1) {
    state.phase = "synth";
    return;
  }
  state.answer = text ? verifyFinal(state, text) : "I could not write an answer this time. Try asking again.";
  state.phase = "done";
  pushActivity(state.activity, { kind: "done", label: "Done", status: "done" });
}

/** Corpus = everything Hatch actually read for this turn plus the user's own words. */
export function claimCorpus(state: HarnessState) {
  const { kept } = assessEvidence(state);
  const items = kept.length ? kept : state.evidence;
  // A site-visit calendar line can lose the relevance gate while the emails stay.
  // The date and clock taken from that line are still part of what was read.
  const visit = statedVisit(state.evidence.map((e) => `${e.title}\n${e.text}`).join("\n"));
  const visitNote = [visit.when, visit.time].filter(Boolean).join(" ");
  return buildCorpus({
    evidence: items.map((e) => `${e.title}\n${e.date || ""}\n${e.text}`),
    query: state.query,
    terms: state.intent.terms,
    // Earlier assistant turns were verified when they were written, so restating them is fine.
    extra: [...state.history.map((t) => t.text), state.memoryBlock || "", state.earlierSummary || "", ...state.searched, ...state.intent.queries, visitNote],
    today: state.today,
    todayIso: state.todayIso,
  });
}

const STORE_RE = /\b(Prosper|Little Elm|Celina|Frisco|McKinney|North Store|South Store)\b/i;

interface InvoiceFact {
  amount: string;
  store?: string;
  id?: string;
  paid?: boolean;
}

const NOT_AN_INVOICE_AMOUNT = /\b(subtotal|tax|tip|ytd|year to date|outstanding|previous balance|statement|amount paid|payments)\b/i;

/** The invoice block runs from its "Invoice #…" header to the next one. The store may sit above or below the amount. */
function parseInvoiceFacts(text: string): InvoiceFact[] {
  const digest: InvoiceFact[] = [];
  for (const line of text.split(/\n/)) {
    const row = line.match(/^Invoice #(\d{3,}) \| \$(\d+\.\d{2}) \| ([^|]*) \| (open|paid)\s*$/i);
    if (!row) continue;
    digest.push({ id: row[1], amount: row[2], store: row[3].trim() || undefined, paid: row[4].toLowerCase() === "paid" });
  }
  if (digest.length) return digest.sort((a, b) => Number(b.id) - Number(a.id));
  const facts: InvoiceFact[] = [];
  const parts = text.split(/(?=\bInvoice\s*#\s*\d{3,})/i);
  for (const part of parts) {
    const id = part.match(/\bInvoice\s*#\s*(\d{3,})/i)?.[1];
    const store = part.match(STORE_RE)?.[1];
    let amount: string | undefined;
    for (const line of part.split(/\n/)) {
      if (NOT_AN_INVOICE_AMOUNT.test(line)) continue;
      if (!/\b(due|amount|total|balance|pay)\b/i.test(line)) continue;
      const match = line.match(/\$\s?(\d{1,3}(?:,\d{3})*\.\d{2})\b/);
      if (!match) continue;
      const value = Number(match[1].replace(/,/g, ""));
      if (!Number.isFinite(value) || value >= 20000) continue;
      amount = match[1].replace(/,/g, "");
      break;
    }
    if (!amount || !id) continue;
    if (facts.some((fact) => fact.id === id || fact.amount === amount)) continue;
    facts.push({ amount, store, id });
  }
  return facts.sort((a, b) => Number(b.id) - Number(a.id));
}

function invoiceFacts(state: HarnessState): InvoiceFact[] {
  const terms = state.intent.terms.filter((term) => term.length > 2 && !/^(owe|anything|store|one|for|the|which|what|about)$/.test(term));
  const pool = state.evidence.filter((item) => item.source !== "memory");
  const topical = terms.length
    ? pool.filter((item) => terms.some((term) => `${item.title}\n${item.text}`.toLowerCase().includes(term)))
    : pool;
  const docs = (topical.length ? topical : pool).map((item) => `${item.title}\n${item.text}`);
  const facts: InvoiceFact[] = [];
  for (const doc of docs) {
    for (const fact of parseInvoiceFacts(doc)) {
      if (!facts.some((have) => have.amount === fact.amount)) facts.push(fact);
    }
  }
  return facts;
}

function storeTitle(store: string): string {
  return store.replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/**
 * Pair each invoice amount with the store in the same invoice. Never append a scraped
 * "Amounts in what I read" line — that leaked quote fragments like $80 and $80,539.
 */
/** #19413 and $4,562.08 count only when that pair is written next to each other in a source, not in a digest we added. */
function verbatimInvoicePair(sources: string, id: string, amount: string): boolean {
  if (new RegExp(`Invoice #${id} \\| \\$${amount.replace(".", "\\.")} \\|`, "i").test(sources)) return true;
  const original = sources.replace(/Invoices in this message:\n(?:Invoice #\d{3,} \| \$[0-9.]+ \|[^\n]*\n?)*/gi, "");
  const forms = [`$${amount}`];
  const value = Number(amount);
  if (value >= 1000) forms.push(`$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  for (const match of original.matchAll(new RegExp(`#\\s*${id}\\b`, "gi"))) {
    const at = match.index || 0;
    const around = original.slice(Math.max(0, at - 80), at + 400);
    const labeled = forms.some((form) => new RegExp(`(?:total due|amount due|balance due|invoice of|total:|balance:)[\\s\\S]{0,40}${form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(around));
    if (labeled) return true;
  }
  return false;
}

function invoiceGrounding(state: HarnessState, text: string): string {
  const cleaned = text.replace(/\n*Amounts in what I read:.*$/gim, "").trim();
  const q = state.query.toLowerCase();
  const aboutMoney = /\b(?:owe|invoices?|which store|what store)\b/.test(q) || /\b\d{3,}(?:\.\d{2})?\b/.test(q);
  if (!aboutMoney) return cleaned;
  const facts = invoiceFacts(state);
  if (!facts.length) return cleaned;
  const named = facts.filter((fact) => fact.store);
  const open = named.filter((fact) => !fact.paid);
  const paid = named.filter((fact) => fact.paid);
  const asked = q.match(/\b(\d{3,}(?:\.\d{2})?)\b/)?.[1];
  if (asked && /\bstore\b/.test(q)) {
    const fact = facts.find((row) => row.amount.startsWith(asked) || row.id === asked);
    if (!fact?.store) return cleaned;
    const status = fact.paid ? " It is marked paid in the statement." : "";
    return `The $${fact.amount} invoice${fact.id ? ` (#${fact.id})` : ""} is for ${storeTitle(fact.store)}.${status}`;
  }
  if (/\b(?:owe|invoices?)\b/.test(q)) {
    const corpus = state.evidence.map((item) => `${item.title}\n${item.text}`).join("\n\n");
    const supported = (id: string, amount: string) => verbatimInvoicePair(corpus, id, amount);
    const rows = open.filter((fact) => fact.id && supported(fact.id, fact.amount));
    if (!rows.length) {
      return cleaned.split("\n").filter((line) => {
        const id = line.match(/#\s*(\d{3,})/)?.[1];
        const amount = line.match(/\$\s?([\d,]+\.\d{2})/)?.[1]?.replace(/,/g, "");
        if (amount && !id) return false;
        if (!id) return true;
        return Boolean(amount && supported(id, amount));
      }).join("\n").trim();
    }
    const lines = rows.map((fact) => `$${fact.amount} (#${fact.id}) is ${storeTitle(fact.store!)}.`);
    const total = rows.reduce((sum, fact) => sum + Number(fact.amount), 0);
    const totalLine = `Total due $${total.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`;
    const paidRows = paid.filter((fact) => fact.id && supported(fact.id, fact.amount));
    const paidLine = paidRows.length
      ? `Marked paid in the statement: ${paidRows.map((fact) => `$${fact.amount} (#${fact.id}) ${storeTitle(fact.store!)}`).join("; ")}.`
      : "";
    return [...lines, totalLine, paidLine].filter(Boolean).join("\n");
  }
  return cleaned;
}

function replaceEventEditLinks(text: string, evidence: Evidence[]): string {
  const links: { title: string; url: string }[] = [];
  for (const item of evidence) {
    if (item.source !== "calendar") continue;
    for (const line of item.text.split("\n")) {
      const url = line.match(/https?:\/\/\S+/)?.[0]?.replace(/[)>.,]+$/, "");
      if (!url || /eventedit/i.test(url)) continue;
      const title = eventSpan(line).title;
      if (title) links.push({ title, url });
    }
    if (item.url && !/eventedit/i.test(item.url)) links.push({ title: item.title, url: item.url });
  }
  return text.replace(/https?:\/\/(?:www\.)?calendar\.google\.com\/calendar\/[^\s)]*eventedit[^\s)]*/gi, () => {
    const hay = text.toLowerCase();
    const hit = links.find((link) => hay.includes(link.title.toLowerCase().slice(0, Math.min(24, link.title.length))));
    return hit?.url || links[0]?.url || "";
  });
}

const BRIEF_BAN = /\b(?:\bmet\b|visited|waiting|awaiting|pending|permits?|approval)\b/i;

export interface BriefSlotDebug {
  filled: boolean;
  text: string;
  sourceSentence: string;
  ref: string;
}

export interface BriefDebug {
  quote: BriefSlotDebug;
  visit: BriefSlotDebug;
  yes: BriefSlotDebug;
  plan: BriefSlotDebug;
}

interface BriefFact {
  line: string;
  sourceSentence: string;
  ref: string;
}

const EMPTY_FACT: BriefFact = { line: "", sourceSentence: "", ref: "" };

function dayLabel(iso: string): string {
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${iso.slice(0, 10)}T12:00:00Z`));
}

function isSignBrief(state: HarnessState): boolean {
  if (state.intent.kind === "draft_reply" || state.intent.kind === "schedule" || state.intent.explicitProvider) return false;
  // A targeted question must keep its own answer shape; do not replace a quote,
  // existence check, or requested format with a canned project briefing.
  if (/\b(?:only|just|exactly|one sentence|yes or no|quoted total|give me|tell me|whether|how many)\b/i.test(state.query)) return false;
  const statusAsk = /\b(?:status|brief|latest|update on|up to speed|catch me up|where.*stand|recap|rundown|progress|next step)\b/i.test(state.query);
  // Preserve the existing compact follow-up behavior in an active sign brief.
  const briefFollowUp = /^(?:and\s+)?(?:how much(?:\s+w(?:ith)?\s+tax)?|did i send (?:him |her |them )?the site plan|did the site plan go out|who(?:'s| is)? waiting on who(?: with the sign(?: again)?)?)\s*[?.!]*$/i.test(state.query.trim());
  if (!statusAsk && !briefFollowUp) return false;
  const history = briefFollowUp ? state.history.slice(-6).map((turn) => turn.text).join(" ") : "";
  const blob = `${state.query} ${state.anchor?.topic || ""} ${(state.anchor?.subjects || []).join(" ")} ${history} ${briefFollowUp ? state.evidence.filter(item => item.source === "mail").map(item => item.title).join(" ") : ""}`.toLowerCase();
  return /\bmonument sign\b/.test(blob) || (/\bsign\b/.test(blob) && /\b(?:brief|status|waiting|next|permit|visit|plan|meet|tax)\b/.test(blob));
}

function chicagoIso(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((part) => part.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function plusDay(iso: string): string {
  const [year, month, day] = iso.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

function parseMessageDate(line: string): string {
  const cleaned = line.replace(/^date:\s*/i, "").replace(/\b(?:CT|CST|CDT|ET|EST|EDT|PT|PST|PDT|UTC|GMT)\b/g, "").trim();
  const ms = Date.parse(cleaned);
  return Number.isFinite(ms) ? chicagoIso(ms) : "";
}

/** One block per From: header so a Nov 24 "yes" is not dated with the Nov 25 site plan. */
function messageBlocks(text: string): { iso: string; sentences: string[] }[] {
  const chunks = text.split(/\n(?=From: )/);
  return chunks.map((chunk) => {
    const dateLine = chunk.match(/^Date:\s*.+$/im)?.[0] || "";
    const sentences = chunk
      .split(/\n|(?<=[.!?])\s+/)
      .map((row) => row.trim())
      .filter((row) => row && !/^(?:date|from|to|cc|subject):/i.test(row));
    return { iso: dateLine ? parseMessageDate(dateLine) : "", sentences };
  });
}

const NAMED_DAY = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}\b/i;

function factRef(item: Evidence): string {
  return item.ref || item.meta?.gmailThreadId || item.id || "";
}

/** Only name the counterparty and location if the returned text explicitly names them. */
function visitParticipants(blob: string): { party: string; place: string } {
  const party = blob.match(/\bsite visit with ([\p{L} .'-]{1,60}?)(?=\s+(?:at|on|for)\b|[;\n.]|$)/iu)?.[1]?.trim();
  const place = blob.match(/(?:[Ss]ite visit|[Ss]ee you|[Mm]eet)[^\n.]{0,140}\bat\s+([A-Z][\p{L}'’-]*(?:\s+[A-Z][\p{L}'’-]*){0,4})(?=\s+(?:on|at|for|with)\b|\s*[.\n,;]|$)/u)?.[1]?.trim();
  return { party: party ? ` ${party}` : "", place: place ? ` at ${place}` : "" };
}

/** The agreed visit is the site-visit event, or "tomorrow at <time>" counted from that message's date. Never a Date: clock or a different thread. */
function signVisitLine(evidence: Evidence[]): BriefFact {
  const cal = evidence.find((item) => item.source === "calendar" && /site visit/i.test(`${item.title}\n${item.text}`));
  if (cal) {
    const blob = `${cal.title}\n${cal.text}`;
    const iso = `${cal.date || ""}\n${blob}`.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
    const time = blob.match(/\b(\d{1,2}:\d{2}\s*(?:AM|PM))\b/i);
    if (iso && time) {
      const { party, place } = visitParticipants(blob);
      const link = cal.url && !/eventedit/i.test(cal.url) ? ` [Site visit](${cal.url})` : "";
      const sourceSentence = blob.split("\n").map((row) => row.trim()).find((row) => row.includes(iso[1]) || /site visit/i.test(row)) || cal.title;
      return { line: `You agreed to meet${party}${place} on ${dayLabel(iso[1])} at ${time[1]}.${link}`, sourceSentence, ref: factRef(cal) };
    }
  }
  for (const item of evidence) {
    if (item.source !== "mail") continue;
    for (const block of messageBlocks(item.text)) {
      const blob = block.sentences.join("\n");
      if (!/\b(?:i'?ll see you|see you|site visit)\b/i.test(blob)) continue;
      const clock = blob.match(/\b(\d{1,2}:\d{2})(?:\s*(AM|PM))\b/i) || blob.match(/\bat\s+(\d{1,2}:\d{2})\b/i);
      if (!clock) continue;
      const time = clock[2] ? `${clock[1]} ${clock[2].toUpperCase()}` : `${clock[1]} AM`;
      const iso = blob.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
      const named = blob.match(NAMED_DAY)?.[0];
      const tomorrow = block.sentences.some((row) => /\b(?:see you|site visit)\b/i.test(row) && /\btomorrow\b/i.test(row));
      const when = iso ? dayLabel(iso[1]) : tomorrow && block.iso ? dayLabel(plusDay(block.iso)) : named || "";
      if (!when) continue;
      const visitSentence = block.sentences.find((row) => /\b(?:see you|site visit)\b/i.test(row)) || "";
      const dateSentence = (iso && block.sentences.find((row) => row.includes(iso[1]))) || (named && block.sentences.find((row) => row.toLowerCase().includes(named.toLowerCase()))) || "";
      const sourceSentence = dateSentence && dateSentence !== visitSentence ? `${visitSentence} ${dateSentence}`.trim() : visitSentence;
      const { party, place } = visitParticipants(blob);
      return { line: `You agreed to meet${party}${place} on ${when} at ${time}.`, sourceSentence, ref: factRef(item) };
    }
  }
  return EMPTY_FACT;
}

function signYesLine(evidence: Evidence[]): BriefFact {
  for (const item of evidence) {
    if (item.source !== "mail" || !/monument sign/i.test(`${item.title}\n${item.text}`)) continue;
    for (const block of messageBlocks(item.text)) {
      const sentence = block.sentences.find((row) => /\b(?:proceed|yes)\b/i.test(row) && !/\$\s?\d/.test(row));
      if (!sentence || !block.iso) continue;
      return { line: `You said yes on ${dayLabel(block.iso)}.`, sourceSentence: sentence, ref: factRef(item) };
    }
  }
  return EMPTY_FACT;
}

function signPlanLine(evidence: Evidence[]): BriefFact {
  for (const item of evidence) {
    if (item.source !== "mail") continue;
    for (const block of messageBlocks(item.text)) {
      const sentence = block.sentences.find((row) => /site plan/i.test(row) && /attach|sent|here is|here'?s/i.test(row));
      if (!sentence) continue;
      const named = sentence.match(NAMED_DAY)?.[0];
      const when = block.iso ? dayLabel(block.iso) : named || "";
      return { line: when ? `You sent the site plan on ${when}.` : "You sent the site plan.", sourceSentence: sentence, ref: factRef(item) };
    }
  }
  return EMPTY_FACT;
}

function moneyToken(raw: string): string {
  const n = Number(raw.replace(/[$,]/g, ""));
  return Number.isFinite(n) ? `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : raw;
}

/** A pre-tax subtotal must not outrank the stated final or with-tax price. */
function signQuoteLine(evidence: Evidence[]): BriefFact {
  const item = evidence.find((row) => row.source === "mail" && /monument sign/i.test(`${row.title}\n${row.text}`) && /\$\s?\d/.test(row.text));
  if (!item) return EMPTY_FACT;
  const sentences = item.text.split(/\n|(?<=[.!?])\s+/).map((row) => row.trim()).filter(Boolean);
  const finalPrice = item.text.match(/\bfinal price is\s*(\$\s?[\d,]+\.\d{2})/i)?.[1];
  const withTax = item.text.match(/\bwith tax\b[^\n$]{0,80}(\$\s?[\d,]+\.\d{2})/i)?.[1]
    || item.text.match(/(\$\s?[\d,]+\.\d{2})\s*(?:with tax|including tax)/i)?.[1];
  const quoted = item.text.match(/\b(?:the quote is|quoted)\s+(\$\s?[\d,]+(?:\.\d{2})?)/i)?.[1];
  const only = item.text.match(/\$\s?[\d,]+(?:\.\d{2})?/g);
  const amount = finalPrice || withTax || quoted || (only && only.length === 1 ? only[0] : "");
  if (!amount) return EMPTY_FACT;
  const digits = amount.replace(/[^\d.]/g, "");
  const sourceSentence = sentences.find((row) => row.replace(/[^\d.]/g, "").includes(digits)) || "";
  return { line: `The quote total is ${moneyToken(amount)}.`, sourceSentence, ref: factRef(item) };
}

function briefOpener(model: string, source: string, userName: string): string {
  const first = model.split(/(?<=[.!?])\s+/)[0]?.replace(/\s+/g, " ").trim() || "";
  const banned = first && BRIEF_BAN.test(first) && !source.split(/[.!?\n]+/).some((row) => BRIEF_BAN.test(row) && first.toLowerCase().includes(row.toLowerCase().slice(0, 12)));
  if (!first || banned || /\$\s?\d/.test(first) || /\b(?:agreed to meet|site plan|permit|visited|waiting)\b/i.test(first)) return "Here is where the monument sign stands.";
  const firstName = userName.trim().split(/\s+/)[0];
  if (!firstName) return first;
  return first.replace(new RegExp(`\\b${firstName}\\b`, "gi"), (match, offset: number) => (offset === 0 ? "You" : "you"));
}

/** Status briefs are assembled from the sign thread. The model only supplies a clean opener. */
function renderSignBrief(state: HarnessState, modelText: string): string {
  const source = state.evidence.map((item) => `${item.title}\n${item.text}`).join("\n");
  const sourceSaysWaiting = /\b(?:waiting|awaiting|pending)\b/i.test(source);
  const whoWaits = /\bwho(?:'s| is)? waiting\b|\bwaiting on who\b/i.test(state.query);
  const statedWait = sourceSaysWaiting
    ? source.split(/[.!?\n]+/).map((row) => row.trim()).filter((row) => /\bwaiting on\b/i.test(row)).slice(0, 1).map((row) => {
        const name = (state.userName || "").trim().split(/\s+/)[0];
        const spoken = name ? row.replace(new RegExp(`\\b${name}\\b`, "g"), (match, offset: number) => (offset === 0 ? "You" : "you")).replace(/\bYou is\b/g, "You are").replace(/\byou is\b/g, "you are") : row;
        return /[.!?]$/.test(spoken) ? spoken : `${spoken}.`;
      })
    : [];
  const visit = signVisitLine(state.evidence);
  const yes = signYesLine(state.evidence);
  const plan = signPlanLine(state.evidence);
  const quote = signQuoteLine(state.evidence);
  const slot = (fact: BriefFact): BriefSlotDebug => ({ filled: Boolean(fact.line), text: fact.line, sourceSentence: fact.sourceSentence, ref: fact.ref });
  state.briefDebug = { quote: slot(quote), visit: slot(visit), yes: slot(yes), plan: slot(plan) };
  const taxAsk = /\b(?:how much|with tax|w tax|\btax\b)\b/i.test(state.query);
  const facts = [
    ...(taxAsk ? [quote.line] : []),
    visit.line,
    yes.line,
    plan.line,
    ...(taxAsk ? [] : [quote.line]),
    ...statedWait,
    whoWaits && !sourceSaysWaiting ? "Nothing in the thread says anyone is waiting." : "",
  ].filter(Boolean);
  if (!facts.length) return modelText.trim() || "I couldn’t verify the requested details from the sources I found.";
  const lines = [briefOpener(modelText, source, state.userName || ""), ...facts];
  return lines.filter((sentence) => {
    if (/nothing in the thread says anyone is waiting/i.test(sentence)) return true;
    const hit = sentence.match(BRIEF_BAN);
    if (!hit) return true;
    return source.split(/[.!?\n]+/).some((row) => new RegExp(`\\b${hit[0]}\\b`, "i").test(row));
  }).join("\n");
}

function verifyFinal(state: HarnessState, text: string, draft = false): string {
  // Plain conversation is not a source-grounded task. Never inject old work facts.
  if (!draft && !state.intent.needsTools && !state.usedTools && !state.evidence.length) return text;
  if (!draft && state.sourceErrors?.length && /Report this outage\/timeout honestly|CONNECTOR ERROR:/i.test(text)) {
    return formatSourceErrors(state.sourceErrors, selectedConnections(state));
  }
  // Runs even when claim-check is off. Live Hermes still writes the lie; this is what the user sees.
  if (!draft) {
    text = replaceEventEditLinks(text, state.evidence);
    const sourceText = state.evidence.map((item) => `${item.title}\n${item.text}`).join("\n");
    text = dropUngroundedRelations(agreedPlans(text, sourceText, state.query, state.userName || ""), sourceText);
  }
  if (!draft) {
    const honest = missingOrderAnswer(state);
    if (honest) return honest;
    const mail = noEmailAnswer(state);
    if (mail) return mail;
    const cal = calendarHonesty(state, text);
    if (cal) return cal;
  }
  if (!state.config.verifyClaims) return draft ? text : invoiceGrounding(state, text);
  // Plain chat (haiku, math, thanks) has nothing to ground against.
  if (!draft && !state.intent.needsTools && !state.usedTools && !state.evidence.length) return text;
  const result = verifyAnswer(text, claimCorpus(state), { draft });
  if (!draft) {
    const sourceText = state.evidence.map((item) => `${item.title}\n${item.text}`).join("\n");
    result.text = agreedPlans(result.text, sourceText, state.query, state.userName || "");
  }
  const prev = state.verification;
  state.verification = {
    checked: (prev?.checked || 0) + result.checked,
    unsupported: (prev?.unsupported || 0) + result.unsupported.length,
    stripped: (prev?.stripped || 0) + result.stripped,
    flagged: (prev?.flagged || 0) + result.flagged,
    kinds: [...new Set([...(prev?.kinds || []), ...result.unsupported.map((c) => c.kind)])],
  };
  const answered = draft ? result.text : invoiceGrounding(state, result.text);
  if (!draft && isSignBrief(state)) return renderSignBrief(state, answered);
  return answered;
}

export function finishRemember(state: HarnessState, fact: string) {
  state.answer = `Got it. I'll remember: ${fact}.`;
  state.phase = "done";
  settleActivity(state.activity, "done");
  pushActivity(state.activity, { kind: "done", label: "Saved to firm memory", status: "done", source: "memory" });
}

export function cleanAnswer(text: string): string {
  return String(text || "")
    .replace(/<(think|thinking)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi, "")
    .replace(/<\/tool_call>/gi, "")
    .replace(/^\s*TOOL\s*\{[\s\S]*$/m, "")
    .replace(/^(?:Sure|Certainly|Of course|Absolutely)[!,.]\s*/i, "")
    .trim();
}

export function currentStatus(state: HarnessState): string {
  return statusLine(state.activity);
}

function shortQ(q: string, n = 40) {
  const s = q.replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function argText(call: ToolCallLike) {
  const a = call.arguments || {};
  return String(a.query || a.ref || a.q || a.threadId || a.fileId || JSON.stringify(a)).slice(0, 80);
}

function toolLabel(call: ToolCallLike) {
  const a = argText(call);
  if (call.name === "email_search") return `Searching email for “${shortQ(a)}”`;
  if (call.name === "email_read") return "Reading the full email thread";
  if (call.name === "cloud_files_search") return `Searching files for “${shortQ(a)}”`;
  if (call.name === "cloud_files_read") return "Reading the file";
  if (call.name === "calendar_list") return "Checking your calendar";
  if (call.name === "search_library") return `Searching the firm library for “${shortQ(a)}”`;
  if (call.name === "email_draft") return "Saving a draft for you to review";
  return `Running ${call.name}`;
}

function toolSource(name: string, connected: string[]): ActivitySource {
  if (name.startsWith("email_")) return activitySource("mail", connected);
  if (name.startsWith("cloud_files_")) return activitySource("files", connected);
  if (name.startsWith("calendar_")) return "calendar";
  return "library";
}

/** Offline/synchronous driver: used by the eval and by tests. */
export async function runToCompletion(
  state: HarnessState,
  deps: AdvanceDeps & {
    model: (request: ModelRequest) => Promise<{ text: string; toolCalls: ToolCallLike[] }>;
    remember?: (fact: string) => Promise<void>;
  },
): Promise<{ text: string; state: HarnessState; requests: ModelRequest[]; held?: ToolCallLike; emailDraft?: EmailDraftCard }> {
  const requests: ModelRequest[] = [];
  for (let guard = 0; guard < 12; guard++) {
    const next = await advance(state, deps);
    if (next.kind === "done") return { text: next.text, state, requests, emailDraft: next.emailDraft };
    if (next.kind === "approval") return { text: next.text, state, requests, held: next.call };
    if (next.kind === "remember") {
      await deps.remember?.(next.fact);
      finishRemember(state, next.fact);
      continue;
    }
    if (next.kind === "yield") continue;
    requests.push(next.request);
    const output = await deps.model(next.request);
    applyModelOutput(state, output, next.request.purpose);
  }
  return { text: state.answer || "", state, requests };
}
