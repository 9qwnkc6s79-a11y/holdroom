/**
 * Intent + query expansion. Runs before any model call and costs nothing.
 *
 * Turns "get up to speed on the monument sign for the downtown office" into:
 *   kind=status_brief, sources=[mail, files, library],
 *   queries=['"monument sign" "downtown office"', 'monument sign downtown office', 'monument OR signage ...'].
 */
import { detectRecentMetadata, type RecentMetadataRequest } from "./recent-metadata.ts";
import { matchEntities, normalize, rememberRequest, type EntityMatch, type FirmMemory } from "./memory.ts";

export type IntentKind = "remember" | "status_brief" | "find" | "draft_reply" | "schedule" | "chat";
export type SourceKind = "mail" | "files" | "calendar" | "library";

export interface Intent {
  kind: IntentKind;
  needsTools: boolean;
  /** Ordered: the first source is searched first. */
  sources: SourceKind[];
  entities: EntityMatch[];
  /** Content words, filler removed. */
  terms: string[];
  /** Multi-word phrases worth quoting. */
  phrases: string[];
  /** Search queries, strict first. The harness falls back down this list on empty results. */
  queries: string[];
  /** A broader query to widen a status search that came back thin (topic words only). */
  widenQuery?: string;
  /** Gmail-style date filter, e.g. "newer_than:7d". */
  timeFilter?: string;
  /** What the final answer should look like. */
  answerShape: string;
  /** For "remember" intents. */
  fact?: string;
  /** Inclusive YYYY-MM-DD range for calendar asks ("tmrw", "this week"). */
  dateRange?: { from: string; to: string };
  /** True when the ask leaned on earlier turns ("what about the permit?"). */
  followUp: boolean;
  /** "Are you connected to my email?" — answer from the prompt, do not search. */
  capability?: boolean;
  /** Explicit self-contained reasoning must not consume unrelated firm memory. */
  selfContained?: boolean;
  /** A request for the number of calendar events, not their contents. */
  calendarCount?: boolean;
  recentMetadata?: RecentMetadataRequest;
  /** Explicit yes/no (and optional latest-match date) without opening the email. */
  mailExistence?: { latestDate: boolean };
  explicitProvider?: "google" | "microsoft";
}

const FILLER = [
  /\bget (?:me )?up to speed (?:on|with)\b/g,
  /\bcatch me up (?:on|with)?\b/g,
  /\bbring me up to speed (?:on|with)?\b/g,
  /\bwhats? (?:the )?(?:deal|story|status|latest|update) (?:with|on)\b/g,
  /\bwhere (?:are we|do we stand|does it stand|is it) (?:at )?(?:on|with)?\b/g,
  /\bwhat(?:s| is) going on with\b/g,
  /\bcan you\b|\bcould you\b|\bplease\b|\bpls\b|\bplz\b|\blmk\b|\bthx\b|\bthanks\b/g,
  /^\s*(?:search|lookup|locate|dig up|look up)\b\s*/g,
];

const STOP = new Set(
  (
    "a an the and or but for of on in at to from with by about into over is are was were be been being am do does did done have has had " +
    "i me my mine we us our ours you your it its this that these those there here what whats which who whom whose when where why how " +
    "get got give tell show find look see check pull up speed catch latest recent update updates status summary summarize sum brief " +
    "anything something everything all any some info information stuff thing things deal story going on " +
    "email emails mail mails inbox gmail outlook thread threads message messages drive file files doc docs document documents folder " +
    "cal cals gcal ical calendar meeting meetings event events schedule agenda itinerary just really kind sort quick quickly need want know think like can could would should will " +
    "hey hi hello yo ok okay so then also again now today yesterday tomorrow tmrw tmr week month year last next this past new " +
    "current present existing ongoing active follow following followup up waiting left remaining submit submitted submission submitting register registered decide decided decision according " +
    "send sent sending say said saying draft reply respond write wrote tell told ask asked w re regarding wrt " +
    "doing done one ones lately recently pdf docx xlsx csv news approving approve approved fixed done ready due back hear heard ever missed happen happened happening going where wheres whos when whens much many still yet"
  ).split(/\s+/),
);

/** Words that are content-bearing but too generic to search alone. */
const WEAK = new Set(["sign", "project", "job", "site", "plan", "plans", "work", "call", "note", "notes", "cost", "price", "quote"]);

const SYNONYMS: Record<string, string[]> = {
  sign: ["signage"],
  signage: ["sign"],
  permit: ["permitting", "approval"],
  quote: ["estimate", "bid", "proposal"],
  estimate: ["quote", "bid"],
  invoice: ["bill", "payment"],
  pay: ["payment", "paid", "deposit"],
  paid: ["payment", "deposit"],
  payout: ["payment", "deposit"],
  contract: ["agreement"],
  lease: ["rent"],
  install: ["installation"],
  drawings: ["plans", "renderings"],
};

// Work words people fat-finger on a phone. A typo'd search term matches nothing in Gmail, so the
// ask silently falls back to older, looser hits ("monumnet sign" found last month's vendor).
const VOCAB = (
  "monument signage permit permitting invoice invoices estimate proposal contract agreement schedule calendar meeting " +
  "payment payments deposit insurance drawings renderings standards submission deadline overdue reminder statement " +
  "utility utilities landlord property lease contractor inspection installation install quote quotes budget vendor " +
  "doordash ubereats grubhub payroll receipt receipts refund delivery catering espresso equipment maintenance repair " +
  "license renewal electric plumbing construction architect engineer approval approved signed signature attachment " +
  "celina prosper little frisco mcdermott tapmango"
).split(" ");
const VOCAB_SET = new Set(VOCAB);
const TYPO_KEEP = new Set(["proper", "properly", "permits", "invoiced", "scheduled", "meetings", "deposits", "receipt", "approve", "signer", "signee", "statements"]);

function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  let prev2: number[] = [];
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      // Adjacent swap ("monumnet").
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], prev2[j - 2] + 1);
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}

/** Snap a misspelled work word to the vocabulary (same first letter, edit distance 1, or 2 for long words). */
export function fixTypo(word: string): string {
  if (VOCAB_SET.has(word) || word.length < 6 || TYPO_KEEP.has(word)) return word;
  const max = word.length >= 8 ? 2 : 1;
  let best = word;
  let bestD = max + 1;
  for (const v of VOCAB) {
    if (v[0] !== word[0]) continue;
    const d = editDistance(word, v, max);
    if (d < bestD) { best = v; bestD = d; }
  }
  return bestD <= max ? best : word;
}

const CAPABILITY_FILLER = new Set(
  (
    "are you r u do does can could have has is am my our the to a an your me i we what which whats " +
    "apps app sources source accounts account able connected connection connect access hooked linked signed logged set up synced " +
    "see read reach use using email emails mail inbox gmail outlook drive onedrive calendar files file docs doc slack notion " +
    "yet now please just already still right there any anything everything all of in on with for and or it its this that " +
    "hatch assistant bot available working work got get into from be been being not no yes yeah ok okay hey hi " +
    "integration integrations plugin plugins connector connectors youre whats"
  ).split(/\s+/),
);

/**
 * Capability questions ("are you connected to my email?") are about the link,
 * not about a message or a file. Leftover topic words mean they want a search.
 */
export function isCapabilityQuestion(raw: string): boolean {
  const lower = normalize(String(raw || "")).replace(/\s+/g, " ").trim();
  if (!lower) return false;
  const asks =
    /\b(are you|youre|r u|do you|can you|could you|have you|are we)\b/.test(lower) ||
    /^(is|are) (my |our |the )?(email|gmail|inbox|mail|drive|calendar|slack|notion|files)\b/.test(lower) ||
    /\b(what|whats|which) (apps|sources|accounts|connectors )?(are )?(you )?(connected|linked|hooked)\b/.test(lower) ||
    /\bwhat (can|do) you (access|see|read|reach|use)\b/.test(lower) ||
    /\b(whats connected|what are you connected to)\b/.test(lower);
  if (!asks) return false;
  const about = /\b(connected|connection|connect|access|hooked|linked|synced|see|read|reach|use|able)\b/.test(lower);
  if (!about) return false;
  const leftover = lower.split(/\s+/).filter((word) => word && !CAPABILITY_FILLER.has(word) && !/^\d+$/.test(word));
  return leftover.length === 0;
}

/**
 * A self-contained example is not an invitation to retrieve firm data. An
 * explicitly requested search still wins ("find the hypothetical costs in my Drive").
 */
function requestsExternalLookup(text: string): boolean {
  return /\b(?:find|search|look up|pull up|retrieve|read|check|locate)\b[\s\S]{0,90}\b(?:my|our|the)?\s*(?:email|inbox|mail|gmail|outlook|drive|onedrive|calendar|files?|docs?|library)\b/i.test(text) ||
    /\b(?:my|our)\s+(?:email|inbox|mail|gmail|outlook|drive|onedrive|calendar|files?|docs?|library)\b/i.test(text);
}

function selfContainedScenario(raw: string): boolean {
  const text = raw.toLowerCase();
  // An explicit no-search direction is a privacy boundary, not a lookup keyword.
  if (/\b(?:do not|don't|never|without|no need to)\s+(?:search(?:ing)?|look(?:ing)? up|read(?:ing)?|use|using|access(?:ing)?)\b[\s\S]{0,50}\b(?:records?|sources?|emails?|inbox|mail|gmail|outlook|drive|onedrive|calendar|files?|docs?|library)\b/.test(text)) return true;
  if (requestsExternalLookup(text)) return false;
  return /\b(?:fictional|hypothetical|imaginary)\b/.test(text) ||
    /\b(?:suppose|imagine|assume|let's say)\b[\s\S]{0,180}\d/.test(text) ||
    /\b(?:only|just)\s+(?:use|stick to|work with)\s+(?:the\s+)?(?:numbers|figures|facts|information|data|details|text)\b/.test(text);
}

/** Revisions and continuations of scenarios already in the chat are not fresh searches. */
function selfContainedFollowUp(raw: string, history: { role: string; text: string }[]): boolean {
  if (requestsExternalLookup(raw)) return false;
  const previousUsers = history.filter((turn) => turn.role === "user").slice(-4).reverse();
  if (!previousUsers.length) return false;
  const revision = /^(?:(?:please|ok|okay|actually|no|and|but|now)\s+)?(?:make|rewrite|rephrase|revise|shorten|expand|change|adjust|simplify|try)\b.{0,80}\b(?:that|this|it|the opening|the wording|the answer|the tone|the plan|the line|the example)\b/i;
  const continuation = /^(?:and|but|so|what if|how about|actually|instead|also)\b/i;
  // Follow the most recent hypothetical thread through a short chain of revisions,
  // but don't resurrect it across an unrelated intervening request.
  const relevant = previousUsers.findIndex((turn) => selfContainedScenario(turn.text));
  if (relevant < 0 || previousUsers.slice(0, relevant).some((turn) => requestsExternalLookup(turn.text) || (!revision.test(turn.text) && !continuation.test(turn.text)))) return false;
  return revision.test(raw) || continuation.test(raw);
}

/** Preserve the complete ask for the model, but keep response/privacy instructions
 * out of source queries. This is not a summary: only an unambiguous trailing
 * output request is removed from the search terms. */
export function retrievalText(raw: string): string {
  const responseSuffix = /(?:[.!?;,]\s*|\s+and\s+)(?:please\s+)?(?:(?:tell|give|show|report|return|list)\s+(?:me\s+)?(?:only|just)\b|(?:do not|don't|never)\s+(?:include|mention|show|reveal|disclose|print|return)\b|if\s+(?:you|the (?:app|connector))\s+(?:cannot|can't|couldn't|is not|isn't)\b)/i;
  const boundary = raw.search(responseSuffix);
  return boundary > 0 ? raw.slice(0, boundary).trim() : raw;
}

export function analyzeIntent(
  query: string,
  opts: { memory?: FirmMemory | null; connected?: Set<string>; history?: { role: string; text: string }[]; todayIso?: string; depth?: number } = {},
): Intent {
  const raw = String(query || "").trim();
  // Phone-typing shorthand the user will never search for literally.
  const searchRaw = retrievalText(raw);
  const lower = normalize(searchRaw)
    .replace(/\b(?:wat|wut|wht|waht|whta)\b/g, "what")
    .replace(/\b(?:abt|bout)\b/g, "about")
    .replace(/\b(?:pls|plz)\b/g, "please")
    .replace(/\b(?:tmrw|tmr|tomm?or?ow)\b/g, "tomorrow")
    .replace(/\bw\/(?=\s)/g, "with")
    .replace(/\b[a-z]{6,}\b/g, fixTypo);
  const connected = opts.connected || new Set<string>();
  const hasMail = ["email", "google", "microsoft"].some((k) => connected.has(k));
  const hasFiles = ["google", "microsoft"].some((k) => connected.has(k));
  const hasCalendar = hasFiles;

  const fact = rememberRequest(raw);
  if (fact) {
    return {
      kind: "remember", needsTools: false, sources: [], entities: [], terms: [], phrases: [], queries: [],
      answerShape: "Confirm in one short sentence what you will remember.", fact, followUp: false,
    };
  }

  if (isCapabilityQuestion(raw)) {
    return {
      kind: "chat",
      needsTools: false,
      sources: [],
      entities: [],
      terms: [],
      phrases: [],
      queries: [],
      answerShape:
        "The person is asking what you can reach. Answer in one or two sentences from the connected-sources line. Do not search mail or files, and do not describe messages or files you did not open.",
      followUp: false,
      capability: true,
    };
  }

  if (selfContainedScenario(raw) || selfContainedFollowUp(raw, opts.history || [])) {
    return {
      kind: "chat", needsTools: false, sources: [], entities: [], terms: [], phrases: [], queries: [],
      answerShape: "Use only the supplied scenario or conversation. Explain the reasoning and verify any arithmetic; do not add firm records or assume facts.",
      followUp: false, selfContained: true,
    };
  }

  const recentMetadata = detectRecentMetadata(raw);
  if (recentMetadata) {
    const source = recentMetadata.provider === "gmail" ? "mail" : "files";
    return { kind: "find", needsTools: connected.has("google"), sources: connected.has("google") ? [source] : [],
      recentMetadata, entities: [], terms: [], phrases: [], queries: [], followUp: false,
      answerShape: "Report the latest item timestamp only; never expose its contents." };
  }

  const driveCalendar = /\b(?:social|content|editorial|marketing|posting|campaign|promo|holiday)(?:\s+media)?\s+calendar\b/.test(lower);
  let kind: IntentKind = "chat";
  if (/\b(up to speed|catch me up|status|where (are|do) we|where.*stand|what'?s? (going on|happening|the latest|new)|latest on|update on|any (news|word|update)|recap|summar|brief me|rundown|lowdown|progress)\b/.test(lower)) kind = "status_brief";
  else if (!/\b(?:did|have|has)\s+(?:i|we|you|he|she)\s+send\b/.test(lower) && (/\b(draft|write|reply|respond|follow up|followup|send)\b.{0,40}\b(email|reply|response|note|him|her|them|back)\b/.test(lower) || /^(reply|respond)\b/.test(lower))) kind = "draft_reply";
  else if (!driveCalendar && /\b(cal|calendar|schedule|meeting|meetings|appointment|free|busy|available|availability|when am i|whats on|what's on)\b/.test(lower)) kind = "schedule";
  else if (driveCalendar || /\b(find|where is|wheres|look up|lookup|pull up|did .{1,30} (send|say|reply|email)|what did|who (sent|said|is)|do (i|we) have|search|dig up|locate|the (pdf|doc|contract|quote|invoice|email|file))\b/.test(lower)) kind = "find";

  const entities = matchEntities(searchRaw, opts.memory);

  let stripped = lower;
  for (const re of FILLER) stripped = stripped.replace(re, " ");
  let tokens = stripped.split(/\s+/).filter((t) => t && !STOP.has(t) && t.length > 1 && !/^\d{1,2}$/.test(t));

  // Follow-up: "what about the permit?" or "who is waiting on who with the sign again?" leans on the previous turn.
  let followUp = false;
  let newTerms: string[] = [];
  const prevUser = [...(opts.history || [])].reverse().find((turn) => turn.role === "user");
  const pronounish = /\b(it|that|this|them|those|the same|what about|how about|and the|also|again|still|waiting on|who'?s waiting|who is waiting|the (?:sign|quote|thread|email|mail|message|file|doc|project|permit|proposal|estimate|draft|one))\b/.test(lower);
  const prevEntities = prevUser ? matchEntities(prevUser.text, opts.memory) : [];
  const introducesNewEntity = entities.some((e) => !prevEntities.some((pe) => pe.name === e.name));
  // Short sloppy follow-ups with no pronoun: "why only a 2 for fun", "and how much w tax", "phone #?".
  const shortFollow =
    /^(?:and|so|ok|okay|but|why|how come|how much|how many|how tall|how long|when|where|which|who|whose|did|does|do|is|are|was|were|can|could|same|what about|what kind|what type|whats the|what's the|what is the|phone|email|address|price|cost)\b/.test(lower) &&
    raw.trim().split(/\s+/).length <= 8 &&
    !/^(?:lol|haha|lmao|lmfao)\b/.test(lower) &&
    !/\d+(?:\.\d+)?\s*(?:plus|minus|times|divided|\+|\*|\/|%)\s*\d/.test(lower);
  if (prevUser && (pronounish || shortFollow) && !introducesNewEntity && tokens.length <= (pronounish ? 3 : 5) && kind !== "schedule") {
    // Resolve the previous ask with its own history so chained follow-ups keep the topic
    // ("latest on the sign" -> "who is waiting on who again?" -> "and how much w tax").
    const hist = opts.history || [];
    const prevIdx = hist.lastIndexOf(prevUser);
    const prev = analyzeIntent(prevUser.text, { memory: opts.memory, connected, todayIso: opts.todayIso, history: (opts.depth || 0) < 3 ? hist.slice(Math.max(0, prevIdx - 6), prevIdx) : [], depth: (opts.depth || 0) + 1 });
    if (prev.needsTools || prev.kind === "schedule") {
      followUp = true;
      newTerms = [...tokens];
      tokens = [...new Set([...prev.terms, ...tokens])];
      entities.push(...prev.entities.filter((e) => !entities.some((x) => x.name === e.name)));
      // A short follow-up wants a direct answer, not another full briefing.
      if (kind === "chat" || (kind === "status_brief" && shortFollow)) kind = prev.kind === "remember" || prev.kind === "status_brief" ? "find" : prev.kind;
    }
  }

  // Default to looking things up for work asks; keep math, creative, and casual banter/general asks as plain chat.
  const mathExpr = /^(?:what(?:'?s| is)\s+)?-?\d+(?:\.\d+)?(?:\s*(?:plus|minus|times|multiplied by|divided by|over|\+|-|\*|x|\/)\s*-?\d+(?:\.\d+)?)+\s*\??$/i.test(raw);
  const mentionsSource = /\b(email|emails|mail|inbox|gmail|outlook|drive|onedrive|doc|docs|file|files|pdf|spreadsheet|sheet|calendar|cal|meeting)\b/.test(lower);
  const ownershipSignal = /\b(my|our|we|us|firm|company|boundaries|little elm|prosper|celina|frisco|grand prairie|mcdermott|tapmango|tacos y rocky|onyx|cintas|twc|1120|hatch os)\b/.test(lower);
  const generalAdvice = /\b(rule of thumb|best practice|general rule|typically|in general|how do i make|how to make)\b/.test(lower) && !ownershipSignal && !mentionsSource && entities.length === 0;
  const workSignal =
    !generalAdvice &&
    (entities.length > 0 ||
      mentionsSource ||
      /\b(my|our|we|us|firm|company|store|shop|cafe|coffee|client|vendor|quote|proposal|estimate|invoice|bill|contract|lease|permit|sign|signage|project|job|site|plan|plans|deadline|due|submit|submission|standard|standards|schedule|meeting|call|calendar|patio|heater|heaters|espresso machine|roast|barista|payroll|tax|insurance|account)\b/.test(lower));
  const casualGreeting = /^(?:hey|hi|hello|yo|sup|thanks|thank you|thx|ok|okay|cool|nice|great|awesome|sounds good|got it|good morning|good afternoon|good evening|how are you|whats up|what's up)[!.,?\s]*$/i.test(lower);
  const casualQuestion =
    !workSignal &&
    (/^(?:lol|haha|lmao|lmfao|wtf|bruh|bro|wait|yo)\b/i.test(lower) ||
      /^(?:what(?:'s| is)(?: a| an| the)?|who(?:'s| is)|why(?: is| are)?|how(?: does| do| to)?)\b/.test(lower));
  const aboutHatchSettings =
    (
      /\b(?:my|your|the|hatch)?\s*settings\b/.test(lower) ||
      /\bmodel\s+(?:and\s+)?ethics\b/.test(lower) ||
      /\b(?:which|what) model(?:\s+(?:am i|are you|is hatch|are we|do i|do we)|\s+using)\b/.test(lower) ||
      /\bconnected apps?\b/.test(lower) ||
      /\b(?:my|the|saved) routines?\b/.test(lower)
    ) &&
    !mentionsSource &&
    entities.length === 0;
  const general =
    mathExpr ||
    generalAdvice ||
    casualGreeting ||
    casualQuestion ||
    aboutHatchSettings ||
    /\b(?:article|news story|headline|post)\b[\s\S]{0,80}\b(?:fake|real|legit|true|hoax)\b/i.test(raw) ||
    /\b(haiku|poem|limerick|joke|song|story|riddle|translate|definition|define|synonym|explain (how|what|why)|what is an? |who was|capital of)\b|\d+(\.\d+)?\s*%\s*of\s*\d|^[\d\s+\-*\/x%().,=?]+$|\b(hi|hello|hey|thanks|thank you)\W*$/i.test(raw);
  if (aboutHatchSettings) kind = "chat";
  if (kind === "chat" && !general && (workSignal || ownershipSignal || followUp) && tokens.length && (hasMail || hasFiles)) kind = "find";
  if (kind === "chat" && !mathExpr && (entities.length || mentionsSource) && tokens.length) kind = entities.some((e) => e.kind === "project") ? "status_brief" : "find";

  // Canonical spelling: a typo that fuzzy-matched firm memory searches with the real words.
  for (const entity of entities) {
    const typed = entity.matched.split(" ");
    const real = entity.label.split(" ");
    if (typed.join(" ") === real.join(" ")) continue;
    const at = tokens.indexOf(typed.find((t) => tokens.includes(t)) || "");
    tokens = tokens.filter((t) => !typed.includes(t));
    const content = real.filter((t) => !STOP.has(t));
    tokens.splice(at < 0 ? tokens.length : Math.min(at, tokens.length), 0, ...content);
  }
  tokens = [...new Set(tokens)];

  // Phrases worth quoting: what matched firm memory (in canonical words), and
  // adjacent content words in the user's order when neither is a place/org word.
  const placeWords = new Set(entities.filter((e) => e.kind !== "project").flatMap((e) => e.label.split(" ")));
  const phrases: string[] = [];
  for (const entity of entities) {
    if (entity.kind === "person") continue;
    const label = entity.label.split(" ").filter((t) => !STOP.has(t)).join(" ");
    if (label.includes(" ")) phrases.push(label);
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    const a = tokens[i];
    const b = tokens[i + 1];
    if (placeWords.has(a) || placeWords.has(b)) continue;
    if (!lower.includes(`${a} ${b}`)) continue;
    phrases.push(`${a} ${b}`);
  }
  const uniqPhrases = phrases.filter((p, i) => phrases.indexOf(p) === i).filter((p) => !phrases.some((q) => q !== p && q.includes(p)));

  const terms = tokens;
  const extras = [...new Set(entities.flatMap((e) => e.keywords.map(normalize)).filter(Boolean))];
  const personWords = new Set(entities.filter((e) => e.kind === "person").flatMap((e) => e.label.split(" ")));
  const topic = terms.filter((t) => !placeWords.has(t) && !personWords.has(t));
  const strong = topic.filter((t) => !WEAK.has(t));

  const queries: string[] = [];
  const quote = (p: string) => (p.includes(" ") ? `"${p}"` : p);
  if (uniqPhrases.length) {
    const covered = new Set(uniqPhrases.flatMap((p) => p.split(" ")));
    queries.push([...uniqPhrases.slice(0, 3).map(quote), ...terms.filter((t) => !covered.has(t)).slice(0, 3)].join(" "));
  }
  // Gmail matches whole words, so "pay" misses "Payment": search the synonym groups up front.
  if (terms.slice(0, 6).some((t) => SYNONYMS[t] && !WEAK.has(t))) queries.unshift(terms.slice(0, 6).map((t) => (SYNONYMS[t] ? `(${[t, ...SYNONYMS[t]].join(" OR ")})` : t)).join(" "));
  if (terms.length) queries.push(terms.slice(0, 6).join(" "));
  // Topic only, without the place/person words: "monument sign".
  if (topic.length && topic.length < terms.length) queries.push(topic.slice(0, 4).join(" "));
  // Relax an overlong exact lookup to its strongest adjacent phrase before trying a broad OR.
  if (kind === "find" && /\b(?:gmail|google drive|onedrive|outlook)\b/i.test(searchRaw) && uniqPhrases[0] && terms.length > 2) queries.push(quote(uniqPhrases[0]));
  const broad = [...new Set([...strong.slice(0, 3), ...strong.flatMap((t) => SYNONYMS[t] || []).slice(0, 2), ...extras.slice(0, 2), ...topic.filter((t) => WEAK.has(t)).flatMap((t) => SYNONYMS[t] || []).slice(0, 1)])];
  if (broad.length > 1) queries.push(broad.join(" OR "));
  else if (broad.length === 1) queries.push(broad[0]);
  // A bare "sign" ("sign stuff where are we") means signage; as a verb it matches every "please sign the agreement".
  if (terms.length && terms.every((t) => t === "sign" || t === "signs")) {
    queries.unshift(`signage OR "monument sign" OR "sign permit" OR "sign code" OR "sign quote"`);
  }
  const topicQuery = topic.length && topic.length < terms.length ? topic.slice(0, 4).join(" ") : broad.length > 1 ? broad.join(" OR ") : undefined;
  if (kind === "draft_reply") {
    const named = lower.match(/\b(?:reply to|email to|write to|to)\s+([a-z]{2,})\b/);
    const who = named && !/^(?:the|a|an|me|him|her|them|this|that|sign|it|us)$/.test(named[1]) ? named[1] : "";
    if (who) queries.unshift(`${who} ${topic.slice(0, 3).join(" ")}`.trim(), `from:${who} OR to:${who}`);
    const person = entities.find((e) => e.kind === "person" && e.email);
    if (person) queries.splice(Math.min(1, queries.length), 0, `from:${person.email} OR to:${person.email}`);
  }
  if (followUp && newTerms.length) {
    const anchor = uniqPhrases[0] ? quote(uniqPhrases[0]) : "";
    queries.unshift(newTerms.join(" "));
    if (anchor) queries.unshift(`${anchor} ${newTerms.join(" ")}`);
  }
  for (const entity of entities) {
    if (entity.kind === "person" && entity.email) {
      const rest = topic.slice(0, 3).join(" ");
      queries.splice(Math.min(1, queries.length), 0, `(from:${entity.email} OR to:${entity.email})${rest ? ` ${rest}` : ""}`);
      queries.push(`from:${entity.email} OR to:${entity.email}`);
    }
  }

  let timeFilter: string | undefined;
  if (/\b(today)\b/.test(lower)) timeFilter = "newer_than:1d";
  else if (/\b(yesterday|tmrw|tomorrow|tmr)\b/.test(lower) && kind !== "schedule") timeFilter = "newer_than:2d";
  else if (/\b(this week|past week|last week|lately|recently)\b/.test(lower)) timeFilter = "newer_than:8d";
  else if (/\b(this month|last month|past month)\b/.test(lower)) timeFilter = "newer_than:32d";

  let sources: SourceKind[] = [];
  const wantsFiles = driveCalendar || /\b(drive|onedrive|doc|docs|document|file|files|pdf|spreadsheet|sheet|deck|contract|drawing|drawings|rendering|proof|plans)\b/.test(lower);
  const wantsMail = /\b(email|emails|mail|inbox|gmail|outlook|said|say|sent|send|reply|replied|wrote|heard)\b/.test(lower);
  if (kind === "status_brief") sources = ["mail", "files", "library", ...(/\b(?:sign|visit|meet)\b/.test(lower) ? (["calendar"] as SourceKind[]) : [])];
  else if (kind === "find") sources = wantsFiles && !wantsMail ? ["files", "library", "mail"] : ["mail", "files", "library"];
  else if (kind === "draft_reply") sources = ["mail", "library"];
  else if (kind === "schedule") sources = ["calendar", ...(entities.some((e) => e.kind === "person") ? (["mail"] as SourceKind[]) : [])];
  const ambiguousOrTimed = /\b(meeting|call|walkthrough|install|deadline|due|submit|submission)\b/.test(lower) || (!entities.length && terms.length <= 2);
  if ((kind === "status_brief" || kind === "find") && ambiguousOrTimed && !sources.includes("calendar")) sources.push("calendar");
  // A named provider is an explicit source constraint, not a hint to search
  // unrelated private services when results are scarce. Keep broad research
  // for cross-source requests and unnamed sources.
  const primaryAsk = searchRaw;
  const namesMail = /\b(?:gmail|outlook(?: mail)?)\b/i.test(primaryAsk);
  const namesFiles = /\b(?:google drive|onedrive)\b/i.test(primaryAsk);
  const crossSource = /\b(?:compare|cross[- ]?check|correlate|and\s+(?:my\s+|our\s+|the\s+)?(?:email|mail|files?|documents?|calendar))\b/i.test(primaryAsk);
  let explicitProvider: Intent["explicitProvider"];
  if ((kind === "find" || kind === "status_brief") && !crossSource && namesMail !== namesFiles) {
    sources = namesMail ? ["mail"] : ["files"];
    const google = /\b(?:gmail|google drive)\b/i.test(primaryAsk);
    const microsoft = /\b(?:outlook|onedrive)\b/i.test(primaryAsk);
    if (google !== microsoft) explicitProvider = google ? "google" : "microsoft";
  } else if (kind === "schedule" && !crossSource) {
    const google = /\bgoogle calendar\b/i.test(primaryAsk);
    const microsoft = /\b(?:outlook|microsoft) calendar\b/i.test(primaryAsk);
    if (google !== microsoft) {
      explicitProvider = google ? "google" : "microsoft";
      sources = ["calendar"];
    }
  }
  sources = sources.filter((s) => (s === "mail" ? hasMail : s === "files" ? hasFiles : s === "calendar" ? hasCalendar : true));

  const needsTools = kind !== "chat" && (sources.length > 0 || kind === "draft_reply");

  const answerShape =
    kind === "status_brief"
      ? "A status briefing: one-line 'Bottom line:' first (where it stands), then short bullets or sections ONLY for items with real facts (e.g. Latest, Who is waiting on whom, Key dates & numbers, Next steps). Omit empty sections. Cite sources with clickable markdown links [Title](url) using exact URLs from the evidence."
      : kind === "find"
        ? "Answer directly and concisely in 1-3 short sentences or bullets. Do NOT use a 'Bottom line:' header or status-briefing template. Cite the source with a clickable markdown link [Title](url) when a URL is in the evidence."
        : kind === "draft_reply"
          ? "Call email_draft with to, subject, body, and thread_ref grounded in the thread. Output no commentary before or after."
          : kind === "schedule"
            ? "Lead directly with the events as a clean list (time - title - who) and note any conflicts. Do NOT use a status-briefing template. Include clickable markdown links [Title](url) when provided."
            : "Reply naturally in 1-3 short sentences (or just the direct answer for math/thanks). No preamble, no briefing template, no bullet list unless needed.";

  let dateRange: Intent["dateRange"];
  const dateWords = normalize(raw).replace(/\b(?:tmrw|tmr|tomm?or?ow)\b/g, "tomorrow");
  if (opts.todayIso && /^\d{4}-\d{2}-\d{2}$/.test(opts.todayIso)) {
    const base = new Date(`${opts.todayIso}T12:00:00Z`);
    const day = (n: number) => new Date(base.getTime() + n * 86400000).toISOString().slice(0, 10);
    const explicit = explicitCalendarDate(dateWords, opts.todayIso);
    if (explicit) dateRange = explicit;
    else if (/\b(tmrw|tmr|tomorrow)\b/.test(dateWords)) dateRange = { from: day(1), to: day(1) };
    else if (/\btoday\b/.test(dateWords)) dateRange = { from: day(0), to: day(0) };
    else if (/\bnext week\b/.test(dateWords)) dateRange = { from: day(7 - base.getUTCDay() + 1), to: day(7 - base.getUTCDay() + 7) };
    else if (/\b(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|rsday|urday)?\b/.test(dateWords) && (kind === "schedule" || followUp)) {
      const m = dateWords.match(/\b(sun|mon|tue|wed|thu|fri|sat)/)!;
      const target = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(m[1]);
      const ahead = (target - base.getUTCDay() + 7) % 7;
      const offset = /\b(last|past)\b/.test(dateWords) ? ahead - 7 : /\bnext\b/.test(dateWords) && ahead < 7 ? ahead + (ahead === 0 ? 7 : 0) : ahead;
      dateRange = { from: day(offset), to: day(offset) };
    }
    else if (/\bthis week\b/.test(dateWords) && kind === "schedule") dateRange = { from: day(0), to: day(6 - base.getUTCDay() + 1) };
  }

  const calendarCount = kind === "schedule" && Boolean(dateRange) &&
    (/\b(?:how many|number of|count(?: the)?)\s+(?:calendar\s+)?events?\b/i.test(raw) ||
      /\b(?:calendar\s+)?events?\s*[,;]?\s+and\s+(?:just\s+|only\s+)?(?:the\s+)?(?:number|count)\b/i.test(raw)) &&
    !/\b(?:events?\s+(?:with|about|named|containing|titled)|only events?\s+for)\b/i.test(raw);
  if (calendarCount) sources = hasCalendar ? ["calendar"] : [];
  // The person explicitly requested metadata only. Keep general lookup questions
  // on the existing model-driven path. Do not count capped search results as a total.
  const existenceSuffix = raw.match(/(?:[.!?;,]\s*|\s+and\s+)(?:please\s+)?(?:tell|give|report)\s+(?:me\s+)?(?:only|just)\s+(?:whether|if)\s+(?:a matching (?:email|thread) exists|you found matching (?:emails|threads)|there (?:is|are) (?:any )?matching (?:emails|threads))(?:(?:\s+and\s+)(?:the )?date of the latest matching (?:email|thread))?\s*(?=[.;!?]|$)/i);
  const trailing = existenceSuffix ? raw.slice((existenceSuffix.index || 0) + existenceSuffix[0].length).replace(/^[.?!;,\s]+/, "") : "";
  const metadataOnly = !trailing || /^(?:(?:do not|don't|never)\s+(?:include|mention|reveal|show|print|disclose|return)\b[^.!?]*(?:[.!?]\s*|$)|if\s+(?:you|the connector)\b[^.!?]*(?:[.!?]\s*|$))+$/i.test(trailing);
  const mailExistence = kind === "find" && explicitProvider === "google" && sources.length === 1 && sources[0] === "mail" && terms.length && !followUp && /\babout\b/i.test(searchRaw) && !/\b(?:from|to):/i.test(searchRaw) && existenceSuffix && metadataOnly
    ? { latestDate: /date of the latest matching/i.test(existenceSuffix[0]) }
    : undefined;
  return { kind, needsTools, sources, dateRange, calendarCount, explicitProvider, mailExistence, widenQuery: followUp ? newTerms.join(" ") || topicQuery : topicQuery, entities, terms, phrases: uniqPhrases, queries: [...new Set(queries)].filter(Boolean).slice(0, 5), timeFilter, answerShape, followUp };
}

const MONTH_NUM: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

/** "Friday December 4" is that calendar day, not whichever Friday is coming up. */
function explicitCalendarDate(lower: string, todayIso: string): { from: string; to: string } | undefined {
  const named = lower.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(20\d{2}))?\b/);
  const numeric = lower.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(20\d{2}))?\b/);
  let month = 0;
  let day = 0;
  let year = Number(todayIso.slice(0, 4));
  if (named) {
    month = MONTH_NUM[named[1]] || 0;
    day = Number(named[2]);
    if (named[3]) year = Number(named[3]);
  } else if (numeric) {
    month = Number(numeric[1]);
    day = Number(numeric[2]);
    if (numeric[3]) year = Number(numeric[3]);
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const parsed = new Date(`${iso}T12:00:00Z`);
  if (parsed.getUTCMonth() + 1 !== month || parsed.getUTCDate() !== day) return undefined;
  return { from: iso, to: iso };
}

/** Words in a calendar ask that describe the time window or availability, not an event's title. */
export const CALENDAR_FILLER =
  /\b(?:am|i|do|we|have|anything|any|free|busy|available|availability|open|booked|slot|slots|time|morning|afternoon|evening|night|tonight|noon|lunch ?time|day|days|weekend|weekday|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d{1,2}(?:st|nd|rd|th)?|on|for|the|at|in|this|next|coming|whats|what's|what|is|my|me|cal|cals|gcal|ical|calendar|schedule|events?|meetings?|today|tomorrow|tmrw|tmr|week)\b/gi;

/** True when every search word only names a time window or availability ("am i free friday afternoon"). */
export function isAvailabilityOnly(words: string[] | string): boolean {
  const text = Array.isArray(words) ? words.join(" ") : words;
  return !text.replace(CALENDAR_FILLER, " ").replace(/[^a-z0-9]+/gi, " ").trim();
}

// "in order to" is not a purchase. "board order" / "the order" / "order #12" is.
const ORDER_TOPIC = /\b(?:orders|invoices?|invoiced|shipping|shipments?|shipped|ships|ship|deliver(?:y|ed|ies)|tracking|purchase orders?|p\.o\.s?|(?<!in\s)order(?!\s+to\b))\b/i;
const ORDER_STANDING = /\b(?:status|updates?|where|latest|news|progress|recap|brief|any|ship(?:ped|s|ment|ping)?|deliver(?:y|ed|ies)?|placed|installed|complete[d]?|what about|how about)\b/i;

/**
 * A status/update/shipping question about an order, invoice, or shipment
 * ("any update on the drive thru menu board order"), not a design or calendar lookup.
 */
export function isOrderStatusAsk(query: string, kind?: IntentKind): boolean {
  const q = String(query || "");
  if (kind === "draft_reply" || kind === "remember" || kind === "chat" || kind === "schedule") return false;
  if (!ORDER_TOPIC.test(q)) return false;
  if (kind === "status_brief") return true;
  if (/^(?:and|so|ok|okay)\b/i.test(q.trim())) return true;
  return ORDER_STANDING.test(q);
}

// Strong: this sentence is itself an order/invoice/shipping record.
const STRONG_RECORD = /\b(?:purchase orders?|p\.?o\.?\s*#?\s*\d{3,}|order\s*#\s*[A-Z0-9-]+|order\s*(?:no|number|num)\b|(?:your|our|my|this)\s+order\b|the\s+order\s+(?:was|is|has|had|#|number|no\b)|order\s+(?:was\s+|is\s+|has\s+been\s+|has\s+)?(?:placed|confirmed|shipped|complete|completed)\b|placed\s+(?:the\s+|an\s+|our\s+|my\s+)?order\b|shipment\b|shipping\s+(?:confirmation|notice|update|label)\b|tracking(?:\s+number|\s*#)\s*[A-Z0-9-]+|invoice\s*#\s*[A-Z0-9-]+)/i;
// Weak: the word appears in reviews ("catering invoices", "coffee orders were up") and must sit in the same sentence as the subject.
const WEAK_RECORD = /\b(?:invoice\s*#\s*\d{3,}|(?:has\s+)?shipped|(?:was|were|has been)\s+delivered|delivered\s+(?:via|on|today|order)|delivery\s+(?:confirmation|scheduled|notice|date))\b/i;
const ORDER_RECORD_NEGATION = /\b(?:no|not|without|never|isn'?t|is not|aren'?t|are not|wasn'?t|was not|weren'?t|were not|don'?t|do not|doesn'?t|does not|haven'?t|have not|hasn'?t|has not)\b(?:\s+\w+){0,4}\s+(?:an?\s+|the\s+|any\s+|our\s+|my\s+)?(?:purchase\s+order|orders?|invoices?|shipping|shipments?)\b/gi;

const ORDER_TERM = /^(?:orders?|invoices?|invoiced|shipping|shipments?|shipped|ships|ship|deliver(?:y|ed|ies)|tracking|purchase)$/;

function subjectHit(hay: string, subject: string[]): boolean {
  if (!subject.length) return true;
  const lower = hay.toLowerCase();
  return subject.some((term) => new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(lower));
}

/**
 * True when this text is an order, invoice, or shipping record for the subject.
 * A Month in Review can mention the menu board in one sentence and "catering invoices"
 * in another; those do not combine into an order record. A strong marker may use the
 * document title ("Menu board order confirmation" + "Your order #MB-204 is complete").
 */
export function hasOrderRecordText(text: string, subjectTerms: string[] = []): boolean {
  const raw = String(text || "");
  const nl = raw.indexOf("\n");
  const title = nl >= 0 ? raw.slice(0, nl) : "";
  const body = nl >= 0 ? raw.slice(nl + 1) : raw;
  const subject = subjectTerms.map((t) => t.toLowerCase()).filter((t) => t.length > 2 && !ORDER_TERM.test(t));
  const titleHas = subjectHit(title, subject);
  const sentences = `${title}\n${body}`.split(/(?<=[.!?\n])\s+/);
  for (const sentence of sentences) {
    ORDER_RECORD_NEGATION.lastIndex = 0;
    const cleaned = sentence.replace(ORDER_RECORD_NEGATION, " ");
    const strong = STRONG_RECORD.test(cleaned);
    const weak = WEAK_RECORD.test(cleaned);
    if (!strong && !weak) continue;
    if (!subject.length || subjectHit(sentence, subject) || (strong && titleHas)) return true;
  }
  return false;
}
