/**
 * Live source adapter for the harness: structured search (hits with refs) and
 * full reads, so the agent can open the actual email thread or file instead of
 * stopping at subject lines.
 *
 * Read-only. Uses the firm's existing OAuth connections (connectors.ts). Nothing
 * here sends, writes, or calls any AI API.
 */
import { googleMailRef, googleDriveRef, parseGoogleRef, selectGoogleAccount } from "../google-account-ref.ts";
import { combineSearchResults } from "./search-results.ts";
import { lookupRecentMetadata } from "./recent-metadata.ts";
import { extractPdfTextLite, pickRicherBody } from "../connector-read.ts";
import { isAvailabilityOnly } from "./intent.ts";
import { listConnectors, refreshAccess, refreshAccessStatus, runConnectorTool } from "../connectors.ts";
import { searchLibraryPassages } from "../library-passages.ts";
import { retrieveFirm } from "../store.ts";
import type { Evidence, EvidenceMeta } from "./context.ts";
import type { HarnessTools, Hit, SearchResult, ToolCallLike } from "./engine.ts";
import type { SourceKind } from "./intent.ts";

const TIMEOUT = 10_000;

interface GmailPart {
  mimeType?: string;
  filename?: string;
  body?: { data?: string; size?: number };
  headers?: { name?: string; value?: string }[];
  parts?: GmailPart[];
}

function b64url(data?: string) {
  if (!data) return "";
  try {
    return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  } catch {
    return "";
  }
}

export function htmlToText(html: string): string {
  return String(html || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h\d)>/gi, "\n")
    .replace(/<a\b[^>]*href\s*=\s*["']mailto:([^"'>\s?]+)[^>]*>/gi, " $1 ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

/** Plain text and attachment names from one Gmail message payload. */
export function gmailBody(part: GmailPart | undefined): { text: string; attachments: string[] } {
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: string[] = [];
  const walk = (p?: GmailPart) => {
    if (!p) return;
    if (p.filename) attachments.push(p.filename);
    else if (p.mimeType === "text/plain" && p.body?.data) plain.push(b64url(p.body.data));
    else if (p.mimeType === "text/html" && p.body?.data) html.push(b64url(p.body.data));
    (p.parts || []).forEach(walk);
  };
  walk(part);
  const plainText = plain.join("\n").trim();
  const htmlText = html.length ? htmlToText(html.join("\n")) : "";
  // Square-style notices put details (e.g. which store an invoice is for) only in the HTML part.
  return { text: pickRicherBody(plainText, htmlText), attachments };
}

export { pickRicherBody };

function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/[^a-z0-9$#.]+/g, " ").trim();
}

/** Gmail's snippet sometimes holds details the body lacks; add it as a preview line when it is not already in the body. */
export function snippetLine(snippet: string | undefined, body: string): string {
  const snip = htmlToText(String(snippet || "")).trim();
  if (snip.length < 20) return "";
  const head = normalizeForMatch(snip).slice(0, 60);
  if (!head || normalizeForMatch(body).includes(head)) return "";
  return `Preview: ${snip}`;
}

/** Gmail puts headers on payload.headers. Some messages only have them on a nested MIME part. */
export function gmailHeader(part: GmailPart | undefined, name: string): string {
  const direct = part?.headers?.find((h) => (h.name || "").toLowerCase() === name.toLowerCase())?.value || "";
  if (direct) return direct;
  for (const child of part?.parts || []) {
    const nested = gmailHeader(child, name);
    if (nested) return nested;
  }
  return "";
}

type JsonResult<T> =
  | { ok: true; data: T }
  | { ok: false; timedOut?: boolean; authError?: boolean; status?: number; error: string };

async function getJsonResult<T>(url: string, token: string): Promise<JsonResult<T>> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT) });
  } catch (err) {
    const timedOut = err instanceof Error && /timeout|abort/i.test(`${err.name} ${err.message}`);
    return {
      ok: false,
      timedOut,
      error: timedOut ? "Request timed out" : err instanceof Error ? err.message : "Network error",
    };
  }
  if (!res.ok) {
    const authError = res.status === 401 || res.status === 403;
    return {
      ok: false,
      authError,
      status: res.status,
      error: authError ? `Authorization failed (${res.status})` : `HTTP ${res.status}`,
    };
  }
  const data = (await res.json().catch(() => null)) as T | null;
  if (data === null) return { ok: false, error: "Invalid JSON response" };
  return { ok: true, data };
}

function formatCentralTimestamp(ms: number): string {
  const tz = process.env.HATCH_TIME_ZONE || "America/Chicago";
  try {
    return (
      new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }).format(new Date(ms)) + " CT"
    );
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  }
}

function extractEmailAddr(raw: string): string {
  const angle = /<([^>\s]+@[^>\s]+)>/.exec(raw);
  if (angle) return angle[1].trim().toLowerCase();
  const bare = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(raw);
  return bare ? bare[1].trim().toLowerCase() : "";
}

/** Amazon SES envelope, bounce, and no-reply addresses are not the person to reply to. */
export function isBounceAddress(addr: string): boolean {
  return /@(?:[\w.-]*amazonses\.com|[\w.-]*amazonses\.net)$/i.test(addr)
    || /(?:^|[.@])(?:bounces?|mailer-daemon|no-?reply|donotreply)(?:@|[.+])/i.test(addr);
}

/**
 * Who a reply goes to. Skip the mailbox's own addresses and SES/bounce envelopes.
 * The latest message is often from the mailbox owner; the person to write is the
 * external From, or the To on a message the owner sent.
 */
export function chooseHumanReply(
  headers: { from?: string; sender?: string; replyTo?: string; to?: string }[],
  selfAddresses: string | string[] = "",
): string {
  const self = new Set(
    (Array.isArray(selfAddresses) ? selfAddresses : [selfAddresses])
      .map((addr) => extractEmailAddr(addr) || addr.toLowerCase())
      .filter(Boolean),
  );
  const human = (raw?: string) => {
    const addr = extractEmailAddr(raw || "");
    if (!addr || self.has(addr) || isBounceAddress(addr)) return "";
    return addr;
  };
  for (let i = headers.length - 1; i >= 0; i--) {
    const row = headers[i];
    const fromAddr = extractEmailAddr(row.from || "");
    if (fromAddr && self.has(fromAddr)) {
      const to = human(row.to);
      if (to) return to;
      continue;
    }
    const external = human(row.from) || human(row.sender);
    if (external) return external;
    const reply = human(row.replyTo);
    if (reply) return reply;
  }
  return "";
}

const STORE_NEAR = /\b(Prosper|Little Elm|Celina|Frisco|McKinney|North Store|South Store)\b/i;

const MONEY = String.raw`\$\s?(\d{1,3}(?:,\d{3})*\.\d{2})`;

/** The last Total Due / Amount due in the window. A bare "Total $4,562.08" earlier in the HTML is not that field. */
function labeledAmount(window: string): string {
  const all = [...window.matchAll(new RegExp(`(?:total due|amount due|balance due|invoice of|total:|balance:)\\s*[:\\s]{0,30}${MONEY}`, "gi"))];
  return all[all.length - 1]?.[1]?.replace(/,/g, "") || "";
}

/** #1922 and $753.75 must both be written next to each other. A summed total or jammed digits do not count. */
function amountNearId(window: string, id: string, amount: string): boolean {
  const forms = [`$${amount}`];
  const value = Number(amount);
  if (value >= 1000) forms.push(`$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  for (const match of window.matchAll(new RegExp(`#\\s*${id}\\b`, "gi"))) {
    const at = match.index || 0;
    const around = window.slice(Math.max(0, at - 80), at + 400);
    if (forms.some((form) => around.includes(form))) return true;
  }
  return false;
}

/**
 * Square puts the number in "invoice waiting (#1922)" and the amount in "Total Due $753.75".
 * A bare #19413 next to other digits is not an invoice.
 */
export function invoiceDigest(text: string): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  const push = (id: string, amount: string, store: string, window: string) => {
    const value = Number(amount);
    if (!id || seen.has(id) || !Number.isFinite(value) || value <= 0 || value >= 20000) return;
    seen.add(id);
    const receipt = /\byou paid an invoice\b|\bpayment receipt\b/i.test(window);
    const stillOpen = /\boverdue\b|\binvoice waiting\b/i.test(window);
    const storeName = (store.match(STORE_NEAR)?.[1] || "").replace(/\b\w/g, (letter) => letter.toUpperCase());
    lines.push(`Invoice #${id} | $${amount} | ${storeName} | ${receipt && !stillOpen ? "paid" : "open"}`);
  };
  for (const match of text.matchAll(/(?:invoice waiting|you paid an invoice!?)\s*\(#\s*(\d{3,})\)/gi)) {
    const at = match.index || 0;
    const after = text.slice(at + match[0].length);
    const next = after.search(/invoice waiting\s*\(#/i);
    const end = next >= 0 ? at + match[0].length + next : at + 800;
    const window = text.slice(Math.max(0, at - 400), end);
    const amount = labeledAmount(window) || text.slice(0, at).match(new RegExp(`invoice of\\s*${MONEY}`, "i"))?.[1]?.replace(/,/g, "") || "";
    if (!amountNearId(window, match[1], amount)) continue;
    push(match[1], amount, window, window);
  }
  for (const part of text.split(/(?=^Invoice\s*#\s*\d{3,})/im)) {
    const id = part.match(/^Invoice\s*#\s*(\d{3,})/i)?.[1];
    if (!id) continue;
    const head = part.split(/\n/).slice(0, 8).join("\n");
    const amount = labeledAmount(head);
    if (!amountNearId(head, id, amount)) continue;
    push(id, amount, head, part.slice(0, 500));
  }
  return lines.length ? `Invoices in this message:\n${lines.join("\n")}` : "";
}

/** Keep the start of a long message, and a compact invoice list so later rows are not cut off. */
export function mailTextForModel(full: string): string {
  const digest = invoiceDigest(full);
  const head = full.slice(0, 6000);
  return digest ? `${head}\n\n${digest}` : head;
}

function gmailThreadUrl(threadId: string, accountEmail?: string): string {
  const auth = accountEmail ? `?authuser=${encodeURIComponent(accountEmail)}` : "";
  return `https://mail.google.com/mail/${auth}#all/${encodeURIComponent(threadId)}`;
}

async function gmailSearch(scope: string, query: string): Promise<SearchResult> {
  const { accounts, errors } = await refreshAccessStatus(scope, "google");
  const usable = accounts.slice(0, 2);
  if (!usable.length) {
    const firstErr = errors[0];
    if (firstErr) {
      return {
        ok: false,
        hits: [],
        error: firstErr.message,
        timedOut: firstErr.reason === "timeout",
        needsReconnect: firstErr.needsReconnect,
      };
    }
    return { ok: false, hits: [], error: "No usable Google account is connected.", needsReconnect: true };
  }

  const perAccount = await Promise.all(
    usable.map(async (account) => {
      const listRes = await getJsonResult<{ threads?: { id: string; snippet?: string }[] }>(
        `https://gmail.googleapis.com/gmail/v1/users/me/threads?maxResults=${/\b(?:invoice|owe|receipt|payment|billing)\b/i.test(query) || /\b(?:from|to):/i.test(query) ? 20 : 8}&q=${encodeURIComponent(query)}`,
        account.accessToken,
      );
      if (!listRes.ok) return { ok: false as const, err: listRes, hits: [] as Hit[] };
      const threads = (listRes.data.threads || []).slice(0, /\b(?:invoice|owe|receipt|payment|billing)\b/i.test(query) || /\b(?:from|to):/i.test(query) ? 20 : 8);
      const metas = await Promise.all(
        threads.map((thread) =>
          getJsonResult<{ id: string; messages?: { snippet?: string; internalDate?: string; payload?: GmailPart }[] }>(
            `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(thread.id)}?format=metadata&${["Subject", "From", "To", "Cc", "Reply-To", "Sender", "Date", "List-Unsubscribe", "List-Id", "Precedence", "In-Reply-To"].map((name) => `metadataHeaders=${encodeURIComponent(name)}`).join("&")}`,
            account.accessToken,
          ),
        ),
      );
      const hits: Hit[] = [];
      metas.forEach((metaRes, i) => {
        if (!metaRes.ok || !metaRes.data.messages?.length) return;
        const meta = metaRes.data;
        const first = meta.messages![0];
        const last = meta.messages![meta.messages!.length - 1];
        const threadId = threads[i].id;
        const replyTo = chooseHumanReply(
          meta.messages!.map((message) => ({
            from: gmailHeader(message.payload, "From"),
            sender: gmailHeader(message.payload, "Sender"),
            replyTo: gmailHeader(message.payload, "Reply-To"),
            to: gmailHeader(message.payload, "To"),
          })),
          account.email,
        );
        const headers = meta.messages!.flatMap((message) => ["From", "To", "Cc", "Reply-To", "List-Unsubscribe", "List-Id", "Precedence", "In-Reply-To"].flatMap((name) => {
          const value = gmailHeader(message.payload, name);
          return value ? [`${name}: ${value}`] : [];
        })).join("\n");
        hits.push({
          title: gmailHeader(first.payload, "Subject") || "(no subject)",
          ref: googleMailRef(account,threadId),
          date: last.internalDate ? new Date(Number(last.internalDate)).toISOString().slice(0, 10) : undefined,
          from: gmailHeader(last.payload, "From"),
          replyTo: replyTo || undefined,
          headers,
          accountEmail: account.email,
          snippet: `${meta.messages!.length} message(s). Latest: ${last.snippet || ""}`.slice(0, 240),
          url: gmailThreadUrl(threadId, account.email),
        });
      });
      const partial = metas.find(meta => !meta.ok || !meta.data.messages?.length);
      if (partial && !hits.length) return { ok: false as const, err: partial.ok ? {ok:false as const,error:"Gmail message metadata was missing"} : partial, hits };
      return { ok: true as const, hits, note: partial ? "Some Gmail message metadata could not be read." : undefined };
    }),
  );

  const hits = perAccount.flatMap((r) => r.hits);
  const failed = perAccount.filter((r) => !r.ok);
  if (!hits.length && (failed.length === usable.length || (errors.length && !usable.length))) {
    const f = failed[0] as { err: Extract<JsonResult<unknown>, { ok: false }> } | undefined;
    return {
      ok: false,
      hits: [],
      error: f?.err.error || errors[0]?.message || "Gmail search failed",
      timedOut: f?.err.timedOut,
      needsReconnect: f?.err.authError,
    };
  }
  const partial = perAccount.find(r => r.ok && r.note);
  const warn = errors[0]?.message ||
    (failed[0] && "err" in failed[0] ? (failed[0].err.authError ? "A Gmail account needs to be reconnected." : failed[0].err.error) : undefined) ||
    (partial && "note" in partial ? partial.note : undefined) || (accounts.length > usable.length ? "Not all Gmail accounts were searched." : undefined);
  return { ok: true, hits, note: warn };
}

async function gmailRead(
  scope: string,
  ref: string,
): Promise<{ ok: boolean; title?: string; text: string; date?: string; url?: string; meta?: EvidenceMeta; error?: string; timedOut?: boolean; needsReconnect?: boolean }> {
  const parsed = parseGoogleRef(ref);
  if (parsed?.kind !== "mail") return { ok: false, text: "", error: "The saved email reference is invalid. Search Gmail again." };
  const { accounts, errors } = await refreshAccessStatus(scope, "google");
  const account = selectGoogleAccount(accounts, {ref, allAccountsAvailable: errors.length === 0});
  if (!account) {
    const firstErr = !accounts.length ? errors[0] : undefined;
    return { ok: false, text: "", error: firstErr?.message || "The email's original account could not be verified. Search Gmail again.", timedOut: firstErr?.reason === "timeout", needsReconnect: firstErr?.needsReconnect };
  }
  const threadRes = await getJsonResult<{ messages?: { internalDate?: string; snippet?: string; payload?: GmailPart }[] }>(
    `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(parsed.itemId)}?format=full`,
    account.accessToken,
  );
  if (!threadRes.ok) {
    return { ok: false, text: "", error: threadRes.error, timedOut: threadRes.timedOut, needsReconnect: threadRes.authError };
  }
  const thread = threadRes.data;
  if (!thread?.messages?.length) return { ok: false, text: "" };
  const blocks = thread.messages.slice(-12).map((message) => {
    const body = gmailBody(message.payload);
    const date = message.internalDate ? formatCentralTimestamp(Number(message.internalDate)) : gmailHeader(message.payload, "Date");
      return [
      `From: ${gmailHeader(message.payload, "From")}`,
      gmailHeader(message.payload, "Sender") ? `Sender: ${gmailHeader(message.payload, "Sender")}` : "",
      gmailHeader(message.payload, "Reply-To") ? `Reply-To: ${gmailHeader(message.payload, "Reply-To")}` : "",
      `To: ${gmailHeader(message.payload, "To")}`,
      gmailHeader(message.payload, "Cc") ? `Cc: ${gmailHeader(message.payload, "Cc")}` : "",
      gmailHeader(message.payload, "List-Unsubscribe") ? `List-Unsubscribe: ${gmailHeader(message.payload, "List-Unsubscribe")}` : "",
      gmailHeader(message.payload, "List-Id") ? `List-Id: ${gmailHeader(message.payload, "List-Id")}` : "",
      gmailHeader(message.payload, "Precedence") ? `Precedence: ${gmailHeader(message.payload, "Precedence")}` : "",
      gmailHeader(message.payload, "In-Reply-To") ? `In-Reply-To: ${gmailHeader(message.payload, "In-Reply-To")}` : "",
      `Date: ${date}`,
      body.attachments.length ? `Attachments: ${body.attachments.join(", ")}` : "",
      snippetLine(message.snippet, body.text),
      "",
      mailTextForModel(body.text),
    ]
      .filter((line, i, all) => line || i === all.length - 2)
      .join("\n");
  });
  const first = thread.messages[0];
  const last = thread.messages[thread.messages.length - 1];
  const subject = gmailHeader(first.payload, "Subject");
  const accountLower = (account.email || "").toLowerCase();
  // Reply-To on SES mail is often the bounce envelope. Prefer a real From/Sender address.
  let replyToEmail = chooseHumanReply(
    thread.messages.map((message) => ({
      from: gmailHeader(message.payload, "From"),
      sender: gmailHeader(message.payload, "Sender"),
      replyTo: gmailHeader(message.payload, "Reply-To"),
      to: gmailHeader(message.payload, "To"),
    })),
    accountLower,
  );
  if (!replyToEmail) {
    for (let i = thread.messages.length - 1; i >= 0; i--) {
      const candidate = extractEmailAddr(gmailHeader(thread.messages[i].payload, "To"));
      if (candidate && candidate !== accountLower && !isBounceAddress(candidate)) {
        replyToEmail = candidate;
        break;
      }
    }
  }
  const inReplyTo = gmailHeader(last.payload, "Message-ID") || gmailHeader(last.payload, "Message-Id");
  const references = [gmailHeader(last.payload, "References"), inReplyTo].filter(Boolean).join(" ").trim();
  const url = gmailThreadUrl(parsed.itemId, account.email);
  return {
    ok: true,
    title: subject,
    text: blocks.join("\n\n"),
    date: last.internalDate ? new Date(Number(last.internalDate)).toISOString().slice(0, 10) : undefined,
    url,
    meta: {
      threadRef: ref,
      gmailThreadId: parsed.itemId,
      accountEmail: account.email,
      replyToEmail: replyToEmail || undefined,
      subject: subject || undefined,
      inReplyTo: inReplyTo || undefined,
      references: references || undefined,
    },
  };
}

function driveQuery(query: string) {
  const terms = query
    .replace(/["()]/g, " ")
    .split(/\s+OR\s+|\s+/)
    .map((t) => t.replace(/'/g, "").trim())
    .filter((t) => t.length > 2)
    .slice(0, 4);
  if (!terms.length) return "";
  const exact = query.replace(/["()']/g, "").replace(/\s+OR\s+/g, " ").trim();
  if (/\sOR\s/.test(query)) return `trashed = false and (${terms.map((t) => `fullText contains '${t}'`).join(" or ")})`;
  return `trashed = false and (name contains '${exact}' or fullText contains '${exact}' or (${terms.map((t) => `fullText contains '${t}'`).join(" and ")}))`;
}

function isDriveCodeNoise(name: string, query: string): boolean {
  if (/\b(code|typescript|ts|d\.ts|schema|repo|package|lockfile)\b/i.test(query)) return false;
  return /\.(?:d\.ts|d\.cts|d\.mts|map|lock|test\.[jt]sx?|spec\.[jt]sx?)$/i.test(name);
}

async function driveSearch(scope: string, query: string): Promise<SearchResult> {
  const { accounts, errors } = await refreshAccessStatus(scope, "google");
  const usable = accounts.slice(0, 2);
  if (!usable.length) {
    const firstErr = errors[0];
    if (firstErr) {
      return { ok: false, hits: [], error: firstErr.message, timedOut: firstErr.reason === "timeout", needsReconnect: firstErr.needsReconnect };
    }
    return { ok: false, hits: [], error: "No usable Google account is connected.", needsReconnect: true };
  }
  const q = driveQuery(query);
  if (!q) return { ok: true, hits: [] };
  const perAccount = await Promise.all(
    usable.map(async (account) => {
      const dataRes = await getJsonResult<{ files?: { id: string; name: string; mimeType?: string; modifiedTime?: string; webViewLink?: string }[] }>(
        `https://www.googleapis.com/drive/v3/files?pageSize=8&orderBy=modifiedTime desc&q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,modifiedTime,webViewLink)`,
        account.accessToken,
      );
      if (!dataRes.ok) return { ok: false as const, err: dataRes, hits: [] as Hit[] };
      const hits: Hit[] = [];
      for (const file of dataRes.data.files || []) {
        if (isDriveCodeNoise(file.name, query)) continue;
        hits.push({
          title: file.name,
          ref: googleDriveRef(account, file.id, file.mimeType),
          date: file.modifiedTime?.slice(0, 10),
          url: file.webViewLink || `https://drive.google.com/file/d/${encodeURIComponent(file.id)}/view`,
        });
      }
      return { ok: true as const, hits };
    }),
  );
  const hits = perAccount.flatMap((r) => r.hits);
  const failed = perAccount.filter((r) => !r.ok);
  if (!hits.length && failed.length === usable.length) {
    const f = failed[0] as { err: Extract<JsonResult<unknown>, { ok: false }> };
    return { ok: false, hits: [], error: f.err.error, timedOut: f.err.timedOut, needsReconnect: f.err.authError };
  }
  return { ok: true, hits, note: errors[0]?.message || (failed.length ? "A Drive account did not complete the search." : accounts.length > usable.length ? "Not all Drive accounts were searched." : undefined) };
}

async function driveRead(
  scope: string,
  ref: string,
): Promise<{ ok: boolean; title?: string; text: string; date?: string; url?: string; error?: string; timedOut?: boolean; needsReconnect?: boolean }> {
  const parsed = parseGoogleRef(ref);
  if (parsed?.kind !== "drive") return {ok:false,text:"",error:"The saved file reference is invalid. Search Drive again."};
  const { accounts, errors } = await refreshAccessStatus(scope, "google");
  const account = selectGoogleAccount(accounts, {ref, allAccountsAvailable:errors.length === 0});
  if (!account) {
    const firstErr = !accounts.length ? errors[0] : undefined;
    return { ok: false, text: "", error: firstErr?.message || "The file's original account could not be verified. Search Drive again.", timedOut: firstErr?.reason === "timeout", needsReconnect: firstErr?.needsReconnect };
  }
  const id = parsed.itemId;
  const mime = parsed.mime || "";
  const viewUrl = `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`;
  const base = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}`;
  let url = "";
  const isPdf = mime === "application/pdf";
  if (mime === "application/vnd.google-apps.document" || mime === "application/vnd.google-apps.presentation") url = `${base}/export?mimeType=text%2Fplain`;
  else if (mime === "application/vnd.google-apps.spreadsheet") url = `${base}/export?mimeType=text%2Fcsv`;
  else if (/^text\//.test(mime) || mime === "application/json" || isPdf) url = `${base}?alt=media`;
  if (!url) return { ok: true, url: viewUrl, text: "(Hatch can see this file but cannot read its contents yet. Name and date only.)" };
  let res: Response;
  try {
    res = await fetch(url, { headers: { Authorization: `Bearer ${account.accessToken}` }, signal: AbortSignal.timeout(TIMEOUT) });
  } catch (err) {
    const timedOut = err instanceof Error && /timeout|abort/i.test(`${err.name} ${err.message}`);
    return { ok: false, text: "", timedOut, error: timedOut ? "Drive file read timed out" : "Drive read failed" };
  }
  if (!res.ok) {
    return { ok: false, text: "", needsReconnect: res.status === 401 || res.status === 403, error: `Drive read returned HTTP ${res.status}` };
  }
  if (isPdf) {
    const buf = Buffer.from(await res.arrayBuffer());
    const extracted = extractPdfTextLite(buf.subarray(0, 4 * 1024 * 1024));
    return {
      ok: true,
      url: viewUrl,
      text: extracted ? extracted.slice(0, 12000) : "(Scanned/compressed PDF — no extractable plain text.)",
    };
  }
  return { ok: true, url: viewUrl, text: (await res.text()).replace(/\u0000/g, "").slice(0, 12000) };
}

type CalendarEventItem = {
  id: string;
  summary?: string;
  description?: string;
  htmlLink?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  attendees?: { email?: string; displayName?: string }[];
  location?: string;
  /** "transparent" means show as free. "cancelled" is off the calendar. */
  transparency?: string;
  status?: string;
};

/** "13:00" from an ISO stamp, plus "1:00 PM" so the claim check matches either way the model writes it. */
function clock(iso: string): { h24: string; h12: string } | null {
  const m = /T(\d{2}):(\d{2})/.exec(iso);
  if (!m) return null;
  const h = Number(m[1]);
  return { h24: `${m[1]}:${m[2]}`, h12: `${h % 12 || 12}:${m[2]} ${h < 12 ? "AM" : "PM"}` };
}

export function formatCalendarHit(item: CalendarEventItem): Hit {
  const start = item.start?.dateTime || item.start?.date || "";
  const end = item.end?.dateTime || "";
  const who = (item.attendees || []).map((a) => a.displayName || a.email).filter(Boolean).slice(0, 4).join(", ");
  const s = clock(start);
  const e = clock(end);
  const summary = (item.summary || "Untitled").replace(/\s+/g, " ").trim();
  const location = (item.location || "").replace(/\s+/g, " ").trim();
  const cancelled = item.status === "cancelled" || item.transparency === "transparent" || /^cancelled\b/i.test(summary);
  // Include the end time: answers like "1:00–1:30 PM" were stripped as invented because only the start was in evidence.
  const when = s ? `${start.slice(0, 10)} ${s.h24}${e ? `–${e.h24}` : ""} (${s.h12}${e ? `–${e.h12}` : ""})` : `${start.slice(0, 10)} (all day)`;
  const tag = cancelled ? " (cancelled, not busy)" : "";
  const link = item.htmlLink && !/eventedit/i.test(item.htmlLink) ? ` ${item.htmlLink}` : "";
  return {
    title: summary,
    ref: item.id,
    date: start,
    url: item.htmlLink && !/eventedit/i.test(item.htmlLink) ? item.htmlLink : undefined,
    body: `${when}${tag} — ${summary}${location ? ` @ ${location}` : ""}${who ? ` (with ${who})` : ""}${link}`,
  };
}

async function calendarSearch(scope: string, query: string, range?: { from: string; to: string }): Promise<SearchResult> {
  const { accounts, errors } = await refreshAccessStatus(scope, "google");
  const usable = accounts.slice(0, 2);
  if (!usable.length) {
    const firstErr = errors[0];
    if (firstErr) {
      return { ok: false, hits: [], error: firstErr.message, timedOut: firstErr.reason === "timeout", needsReconnect: firstErr.needsReconnect };
    }
    return { ok: false, hits: [], error: "No usable Google account is connected.", needsReconnect: true };
  }
  const timeMin = range ? new Date(`${range.from}T00:00:00-06:00`).toISOString() : new Date().toISOString();
  const timeMax = range ? new Date(`${range.to}T23:59:59-06:00`).toISOString() : new Date(Date.now() + 14 * 86400000).toISOString();
  // "free friday afternoon" names a window, not an event: list the whole window instead of
  // filtering events by those words (which hid a 1 PM interview and led to "you look free").
  const cleanQuery = isAvailabilityOnly(query.replace(/["()]/g, " ").replace(/\bOR\b/g, " "))
    ? ""
    : query
        .replace(/\b(cal|cals|gcal|ical|calendar|schedule|events?|meetings?|today|tomorrow|tmrw|tmr|this week|next week)\b/gi, " ")
        .replace(/\s+/g, " ")
        .trim();

  const perAccount = await Promise.all(
    usable.map(async (account) => {
      const baseUrl = `https://www.googleapis.com/calendar/v3/calendars/primary/events?singleEvents=true&orderBy=startTime&maxResults=250&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}`;
      const primary = await getJsonResult<{ items?: CalendarEventItem[]; nextPageToken?: string }>(
        `${baseUrl}${cleanQuery ? `&q=${encodeURIComponent(cleanQuery)}` : ""}`,
        account.accessToken,
      );
      if (!primary.ok) return { ok: false as const, err: primary, hits: [] as Hit[] };
      let items = primary.data.items || [];
      if (!items.length && cleanQuery) {
        // Fallback: list window without `q` and filter locally (Google Calendar `q` can miss attendee display names or short words).
        const broad = await getJsonResult<{ items?: CalendarEventItem[] }>(baseUrl, account.accessToken);
        if (broad.ok && broad.data.items?.length) {
          const words = cleanQuery.toLowerCase().split(/\s+/).filter((w) => w.length > 1);
          const matched = broad.data.items.filter((it) => {
            const hay = `${it.summary || ""} ${it.description || ""} ${it.location || ""} ${(it.attendees || []).map((a) => `${a.displayName || ""} ${a.email || ""}`).join(" ")}`.toLowerCase();
            return words.some((w) => hay.includes(w));
          });
          items = matched;
        }
      }
      return { ok: true as const, hits: items.map(formatCalendarHit), truncated: Boolean(primary.data.nextPageToken) };
    }),
  );

  const hits = perAccount.flatMap((r) => r.hits);
  const failed = perAccount.filter((r) => !r.ok);
  if (!hits.length && failed.length === usable.length) {
    const f = failed[0] as { err: Extract<JsonResult<unknown>, { ok: false }> };
    return { ok: false, hits: [], error: f.err.error, timedOut: f.err.timedOut, needsReconnect: f.err.authError };
  }
  return { ok: true, hits, note: errors[0]?.message || (failed.length ? "Some calendar accounts did not respond." : perAccount.some((result) => result.ok && result.truncated) ? "Calendar result is incomplete." : accounts.length > usable.length ? "Not all calendar accounts were searched." : undefined) };
}

async function outlookSearch(scope: string, query: string): Promise<SearchResult> {
  const { accounts, errors } = await refreshAccessStatus(scope, "microsoft");
  const account = accounts[0];
  if (!account) {
    const firstErr = errors[0];
    if (firstErr) return { ok: false, hits: [], error: firstErr.message, timedOut: firstErr.reason === "timeout", needsReconnect: firstErr.needsReconnect };
    return { ok: true, hits: [] };
  }
  const q = query.replace(/["()]/g, "").replace(/\s+OR\s+/g, " OR ").replace(/\b(from|to|newer_than):\S+/g, "").trim();
  const dataRes = await getJsonResult<{ value?: { id: string; subject?: string; bodyPreview?: string; receivedDateTime?: string; webLink?: string; from?: { emailAddress?: { name?: string; address?: string } } }[] }>(
    `https://graph.microsoft.com/v1.0/me/messages?$top=5&$search=${encodeURIComponent(`"${q}"`)}&$select=id,subject,bodyPreview,receivedDateTime,webLink,from`,
    account.accessToken,
  );
  if (!dataRes.ok) return { ok: false, hits: [], error: dataRes.error, timedOut: dataRes.timedOut, needsReconnect: dataRes.authError };
  return {
    ok: true,
    hits: (dataRes.data.value || []).map((m) => ({
      title: m.subject || "(no subject)",
      ref: `o:${m.id}`,
      date: m.receivedDateTime?.slice(0, 10),
      from: m.from?.emailAddress?.name || m.from?.emailAddress?.address,
      snippet: m.bodyPreview?.slice(0, 200),
      url: m.webLink,
    })),
  };
}

async function outlookRead(scope: string, ref: string) {
  const account = (await refreshAccess(scope, "microsoft"))[0];
  if (!account) return { ok: false, text: "" };
  const mRes = await getJsonResult<{ subject?: string; webLink?: string; body?: { contentType?: string; content?: string }; receivedDateTime?: string; from?: { emailAddress?: { name?: string; address?: string } } }>(
    `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(ref.slice(2))}?$select=subject,webLink,body,receivedDateTime,from`,
    account.accessToken,
  );
  if (!mRes.ok) return { ok: false, text: "", error: mRes.error, timedOut: mRes.timedOut, needsReconnect: mRes.authError };
  const m = mRes.data;
  const body = m.body?.contentType === "html" ? htmlToText(m.body?.content || "") : m.body?.content || "";
  return {
    ok: true,
    title: m.subject,
    date: m.receivedDateTime?.slice(0, 10),
    url: m.webLink,
    text: `From: ${m.from?.emailAddress?.name || ""} <${m.from?.emailAddress?.address || ""}>\nDate: ${m.receivedDateTime || ""}\n\n${body.slice(0, 8000)}`,
  };
}

type GraphFile = { id: string; name?: string; webUrl?: string; lastModifiedDateTime?: string; size?: number; file?: { mimeType?: string } };
type GraphEvent = { id: string; subject?: string; webLink?: string; start?: { dateTime?: string }; end?: { dateTime?: string }; isAllDay?: boolean; isCancelled?: boolean; showAs?: string };
const GRAPH_ROOT = "https://graph.microsoft.com/v1.0/me";

export async function graphDriveSearch(token: string, query: string): Promise<SearchResult> {
  const clean = query.trim().slice(0, 300);
  const root = clean ? `drive/root/search(q='${encodeURIComponent(clean.replace(/'/g, "''")).replace(/'/g, "%27")}')` : "drive/root/children";
  const result = await getJsonResult<{ value?: GraphFile[] }>(`${GRAPH_ROOT}/${root}?$top=15&$select=id,name,webUrl,lastModifiedDateTime,file`, token);
  if (!result.ok) return { ok: false, hits: [], error: result.error, timedOut: result.timedOut, needsReconnect: result.authError };
  return { ok: true, hits: (result.data.value || []).filter((file) => file.id && file.file).map((file) => ({
    title: file.name || "Untitled file", ref: `od:${file.id}`, date: file.lastModifiedDateTime, url: file.webUrl,
  })) };
}

export async function graphDriveRead(token: string, id: string) {
  const base = `${GRAPH_ROOT}/drive/items/${encodeURIComponent(id)}`;
  const result = await getJsonResult<GraphFile>(`${base}?$select=id,name,webUrl,lastModifiedDateTime,size,file`, token);
  if (!result.ok) return { ok: false, text: "", error: result.error, timedOut: result.timedOut, needsReconnect: result.authError };
  const file = result.data;
  const mime = file.file?.mimeType || "";
  if (!mime.startsWith("text/") && mime !== "application/json" && !/\.(txt|md|csv|json)$/i.test(file.name || "")) {
    return { ok: false, text: "", error: "This OneDrive file type cannot be read as text." };
  }
  try {
    const res = await fetch(`${base}/content`, { headers: { Authorization: `Bearer ${token}`, Range: "bytes=0-32767" }, signal: AbortSignal.timeout(TIMEOUT) });
    if (!res.ok) return { ok: false, text: "", error: `OneDrive content HTTP ${res.status}`, needsReconnect: res.status === 401 || res.status === 403 };
    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let text = "";
    if (reader) {
      try {
        while (text.length < 8000) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += decoder.decode(chunk.value.subarray(0, 32768), { stream: true });
        }
        text += decoder.decode();
      } finally { await reader.cancel().catch(() => undefined); }
    }
    return { ok: true, title: file.name, date: file.lastModifiedDateTime, url: file.webUrl, text: text.slice(0, 8000) };
  } catch (error) {
    return { ok: false, text: "", timedOut: error instanceof Error && /timeout|abort/i.test(error.name), error: "OneDrive content could not be read." };
  }
}

export async function graphCalendarSearch(token: string, query: string, range?: { from: string; to: string }): Promise<SearchResult> {
  const tz = process.env.HATCH_TIME_ZONE || "America/Chicago";
  const boundary = (day: string, time: string) => {
    const offset = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" })
      .formatToParts(new Date(`${day}T${time}Z`)).find((part) => part.type === "timeZoneName")?.value.replace("GMT", "") || "+00:00";
    return `${day}T${time}${offset}`;
  };
  const startDateTime = range ? boundary(range.from, "00:00:00") : new Date().toISOString();
  const endDateTime = range ? boundary(range.to, "23:59:59") : new Date(Date.now() + 14 * 86400000).toISOString();
  const params = new URLSearchParams({ startDateTime, endDateTime, $top: "250", $select: "id,subject,webLink,start,end,isAllDay,isCancelled,showAs" });
  const result = await getJsonResult<{ value?: GraphEvent[]; "@odata.nextLink"?: string }>(`${GRAPH_ROOT}/calendar/calendarView?${params}`, token);
  if (!result.ok) return { ok: false, hits: [], error: result.error, timedOut: result.timedOut, needsReconnect: result.authError };
  const words = isAvailabilityOnly(query) ? [] : query.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2);
  const localTime = (value?: string) => {
    if (!value) return undefined;
    const date = new Date(/[zZ]$|[+-]\d{2}:\d{2}$/.test(value) ? value : value + "Z");
    if (Number.isNaN(+date)) return undefined;
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
    const get = (key: string) => parts.find((part) => part.type === key)?.value || "";
    return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
  };
  const hits = (result.data.value || [])
    .filter((event) => !words.length || words.some((word) => (event.subject || "").toLowerCase().includes(word)))
    .map((event) => formatCalendarHit({
      id: event.id, summary: event.subject, htmlLink: event.webLink,
      start: event.isAllDay ? { date: event.start?.dateTime?.slice(0, 10) } : { dateTime: localTime(event.start?.dateTime) },
      end: event.isAllDay ? { date: event.end?.dateTime?.slice(0, 10) } : { dateTime: localTime(event.end?.dateTime) },
      status: event.isCancelled ? "cancelled" : undefined, transparency: event.showAs === "free" ? "transparent" : undefined,
    }));
  return { ok: true, hits, note: result.data["@odata.nextLink"] ? "Outlook Calendar results are incomplete." : undefined };
}

async function microsoftReadAccess(scope: string) {
  const { accounts, errors } = await refreshAccessStatus(scope, "microsoft");
  const first = errors[0];
  return {
    account: accounts[0],
    error: first?.message || "Microsoft 365 is not connected.",
    timedOut: first?.reason === "timeout",
    needsReconnect: first?.needsReconnect,
  };
}

export function liveTools(scope: string, opts: { kinds: Set<string>; dateRange?: { from: string; to: string } }): HarnessTools {
  return {
    async recentMetadata(request) {
      return lookupRecentMetadata(request, await refreshAccessStatus(scope, "google"));
    },
    async search(source: SourceKind, query: string): Promise<SearchResult> {
      if (source === "mail") {
        const results: SearchResult[] = [];
        let hits = 0;
        if (opts.kinds.has("google")) {
          const result = await gmailSearch(scope, query);
          results.push(result);
          hits += result.hits.length;
        }
        if (!hits && opts.kinds.has("microsoft")) {
          const result = await outlookSearch(scope, query);
          results.push(result);
          hits += result.hits.length;
        }
        if (!hits && opts.kinds.has("email")) {
          const r = await runConnectorTool(scope, "email_search", { query }, false);
          if (r.event.ok && r.extra && !/No mail matched/i.test(r.extra)) results.push({ ok: true, hits: [{ title: `Mailbox search: ${query}`, body: r.extra }] });
          else if (!r.event.ok) results.push({ ok: false, hits: [], error: r.event.detail });
          else results.push({ ok: true, hits: [] });
        }
        return combineSearchResults(results);
      }
      if (source === "files" || source === "calendar") {
        const lookups: Promise<SearchResult>[] = [];
        if (opts.kinds.has("google")) lookups.push(source === "files" ? driveSearch(scope, query) : calendarSearch(scope, query, opts.dateRange));
        if (opts.kinds.has("microsoft")) lookups.push((async () => {
          const { account, ...failure } = await microsoftReadAccess(scope);
          if (!account) return { ok: false, hits: [], ...failure };
          return source === "files" ? graphDriveSearch(account.accessToken, query) : graphCalendarSearch(account.accessToken, query, opts.dateRange);
        })());
        const results = await Promise.all(lookups);
        return combineSearchResults(results);
      }
      const passages = [...(await searchLibraryPassages(scope, query)), ...retrieveFirm(query, 4)];
      return { ok: true, hits: passages.map((p) => ({ title: p.file, body: p.snippet })) };
    },
    async read(source: SourceKind, ref: string) {
      if (source === "mail") {
        if (ref.startsWith("o:")) return opts.kinds.has("microsoft") ? outlookRead(scope, ref) : {ok:false,text:"",error:"That reference is not in the requested email service."};
        return opts.kinds.has("google") ? gmailRead(scope, ref) : {ok:false,text:"",error:"That reference is not in the requested email service."};
      }
      if (source === "files") {
        if (!ref.startsWith("od:")) return opts.kinds.has("google") ? driveRead(scope, ref) : {ok:false,text:"",error:"That reference is not in the requested file service."};
        if (!opts.kinds.has("microsoft")) return {ok:false,text:"",error:"That reference is not in the requested file service."};
        const { account, ...failure } = await microsoftReadAccess(scope);
        return account ? graphDriveRead(account.accessToken, ref.slice(3)) : { ok: false, text: "", ...failure };
      }
      return { ok: false, text: "" };
    },
  };
}

/** Tools the model asks for by name, mapped onto the same live sources. */
export function liveRunNamed(scope: string, tools: HarnessTools) {
  return async (call: ToolCallLike): Promise<{ ok: boolean; text: string; evidence?: Evidence[] }> => {
    const a = call.arguments || {};
    const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : JSON.stringify(v));
    const query = str(a.query || a.q);
    const ref = str(a.ref || a.threadId || a.fileId || a.id);
    const searchAndRead = async (source: SourceKind) => {
      const r = await tools.search(source, query, {});
      if (!r.ok && !r.hits.length) {
        return { ok: false, text: r.error || "Source search failed." };
      }
      const picked = r.hits.slice(0, source === "mail" ? 3 : 2);
      const reads = await Promise.all(
        picked.map(async (hit) => {
          if (hit.body) return { hit, full: { ok: true as const, text: hit.body, url: hit.url, meta: undefined } };
          if (!hit.ref) return { hit, full: { ok: false as const, text: "", url: hit.url, meta: undefined } };
          const full = await tools.read(source, hit.ref, hit.title);
          return { hit, full };
        }),
      );
      const out: Evidence[] = reads.map(({ hit, full }, idx) => ({
        id: `${source}-${idx}`,
        source,
        title: hit.title,
        ref: hit.ref,
        date: hit.date,
        url: full.url || hit.url,
        text: full.ok ? full.text : hit.snippet || "",
        score: 0.55,
        shallow: !full.ok,
        meta: full.meta,
      }));
      return { ok: true, text: out.length ? "" : "Nothing matched.", evidence: out };
    };
    if (call.name === "email_search" || (call.name === "email_read" && !ref)) return searchAndRead("mail");
    if (call.name === "cloud_files_search" || (call.name === "cloud_files_read" && !ref)) return searchAndRead("files");
    if (call.name === "search_library") return searchAndRead("library");
    if (call.name === "calendar_list") return searchAndRead("calendar");
    if (call.name === "email_read" || call.name === "cloud_files_read") {
      const source: SourceKind = call.name === "email_read" ? "mail" : "files";
      const r = await tools.read(source, ref);
      return r.ok
        ? { ok: true, text: "", evidence: [{ id: `${source}-${ref}`, source, title: r.title || ref, ref, date: r.date, url: r.url, text: r.text, score: 0.7, meta: r.meta }] }
        : { ok: false, text: r.error || "Could not open that item." };
    }
    if (call.name === "email_draft") {
      const r = await runConnectorTool(scope, "email_draft", { to: str(a.to), subject: str(a.subject), body: str(a.body || a.text) }, false);
      return { ok: r.event.ok, text: r.event.detail };
    }
    return { ok: false, text: "That tool is not available." };
  };
}

export async function connectedKinds(scope: string): Promise<string[]> {
  const rows = await listConnectors(scope).catch(() => []);
  return [...new Set(rows.map((row) => row.kind))];
}
