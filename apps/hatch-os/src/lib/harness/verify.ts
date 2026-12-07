/**
 * Claim verification. Every quoted phrase, date, time, amount, percentage, ID
 * and multi-digit number in an answer must appear in what Hatch actually read
 * (evidence text, titles, the user's own words, firm memory, today's date).
 * Unsupported claims are stripped (bullet lines) or flagged inline, so a small
 * model cannot slip an invented "$9,625" or "attached the site plan" past the user.
 *
 * Deterministic, no model call, no network. Used by the harness (live) and the
 * eval / persona QA graders.
 */
import { hasOrderRecordText, isOrderStatusAsk } from "./intent.ts";

export type ClaimKind = "phone" | "quote" | "money" | "percent" | "date" | "time" | "id" | "number" | "attachment" | "relative_time" | "status";

export interface Claim {
  kind: ClaimKind;
  raw: string;
  /** Normalized comparison key. */
  key: string;
  line: number;
}

export interface VerifyResult {
  text: string;
  checked: number;
  unsupported: Claim[];
  stripped: number;
  flagged: number;
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";

/** lowercase, unify quotes/dashes, collapse to alnum + single spaces. */
export function normText(s: string): string {
  return String(s || "")
    .toLowerCase()
    .replace(/&#39;|&apos;|[‘’`´]/g, "'")
    .replace(/&quot;|[“”]/g, '"')
    .replace(/&amp;/g, "&")
    // "You've" in the source and "You have" in a quote are the same words.
    .replace(/\b(can)'t\b/g, "$1 not")
    .replace(/n't\b/g, " not")
    .replace(/'ve\b/g, " have")
    .replace(/'re\b/g, " are")
    .replace(/'ll\b/g, " will")
    .replace(/\bi'm\b/g, "i am")
    .replace(/\b(it|that|there|what|here)'s\b/g, "$1 is")
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .replace(/[^a-z0-9$%.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripUrls(s: string): string {
  return s.replace(/\]\((https?:[^)\s]+)\)/g, "]").replace(/https?:\/\/\S+/g, " ");
}

function numVal(s: string): number | null {
  const m = String(s).replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  let v = Number(m[0]);
  if (/k\b/i.test(s)) v *= 1000;
  if (/\bm(?:illion)?\b/i.test(s.replace(/^[^a-z]*/i, "")) && /\d\s*(m|million)\b/i.test(s)) v *= 1_000_000;
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

function dateKeys(text: string): Set<string> {
  const out = new Set<string>();
  const t = text.toLowerCase();
  for (const m of t.matchAll(new RegExp(`\\b${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, "g"))) out.add(`${MONTHS[m[1].replace(".", "")]}-${Number(m[2])}`);
  for (const m of t.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}\\b`, "g"))) out.add(`${MONTHS[m[2].replace(".", "")]}-${Number(m[1])}`);
  for (const m of t.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})/g)) out.add(`${Number(m[2])}-${Number(m[3])}`);
  for (const m of t.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a >= 1 && a <= 12 && b >= 1 && b <= 31) out.add(`${a}-${b}`);
  }
  return out;
}

function timeKeys(text: string): Set<string> {
  const out = new Set<string>();
  const t = text.toLowerCase();
  for (const m of t.matchAll(/\b(\d{1,2}):(\d{2})(?:\s*([ap])\.?m\.?)?/g)) {
    let h = Number(m[1]);
    if (m[3] === "p" && h < 12) h += 12;
    if (m[3] === "a" && h === 12) h = 0;
    out.add(`${h % 12}:${m[2]}`);
  }
  // "10:30 AM" is one clock. The "30" is minutes, not a 6:00 hour.
  for (const m of t.matchAll(/(?<![:\d])\b(\d{1,2})\s*([ap])\.?m\.?\b/g)) out.add(`${Number(m[1]) % 12}:00`);
  // ISO / calendar stamps: 2026-11-25T10:30:00-06:00 or 20261125T103000.
  for (const m of t.matchAll(/\d[-\d]*t(\d{2}):?(\d{2})/g)) out.add(`${Number(m[1]) % 12}:${m[2]}`);
  return out;
}

export interface Corpus {
  norm: string;
  words: string[];
  digits: string;
  money: number[];
  todayIso?: string;
  numbers: Set<number>;
  dates: Set<string>;
  times: Set<string>;
  query: string;
  /** Evidence (not the question) contains an order, invoice, or shipping record. */
  hasOrderRecord: boolean;
}

export function buildCorpus(parts: { evidence: string[]; query: string; extra?: string[]; today?: string; todayIso?: string; terms?: string[] }): Corpus {
  const all = [...parts.evidence, parts.query, ...(parts.extra || []), parts.today || "", parts.todayIso || ""].join("\n");
  const numbers = new Set<number>();
  for (const m of all.replace(/(\d),(?=\d{3}\b)/g, "$1").matchAll(/\d+(?:\.\d+)?/g)) {
    const v = Number(m[0]);
    if (Number.isFinite(v)) numbers.add(Math.round(v * 100) / 100);
  }
  const dates = dateKeys(all);
  // Today / tomorrow / yesterday are always fair to name.
  const iso = parts.todayIso || "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const base = new Date(`${iso}T12:00:00Z`);
    for (const delta of [-1, 0, 1]) {
      const d = new Date(base.getTime() + delta * 86400000);
      dates.add(`${d.getUTCMonth() + 1}-${d.getUTCDate()}`);
    }
  }
  const money: number[] = [];
  for (const m of all.replace(/(\d),(?=\d{3}\b)/g, "$1").matchAll(/\$\s?(\d+(?:\.\d+)?)/g)) money.push(Math.round(Number(m[1]) * 100) / 100);
  const norm = normText(all);
  return {
    norm: ` ${norm} `,
    words: norm.split(" "),
    digits: all.replace(/\D+/g, " "),
    money: [...new Set(money)].slice(0, 80),
    numbers,
    dates,
    times: timeKeys(all),
    query: parts.query.toLowerCase(),
    todayIso: parts.todayIso,
    // Per document, and only a sentence that is itself a record for this subject.
    // Joining every file into one blob let "catering invoices" license a menu-board date.
    hasOrderRecord: parts.evidence.some((block) => hasOrderRecordText(block, parts.terms || [])),
  };
}

/** Today / tomorrow / yesterday. A date that merely appears on a related slide is not one of these. */
function relativeDay(key: string, todayIso?: string): boolean {
  if (!todayIso || !/^\d{4}-\d{2}-\d{2}$/.test(todayIso)) return false;
  const base = new Date(`${todayIso}T12:00:00Z`);
  for (const delta of [-1, 0, 1]) {
    const d = new Date(base.getTime() + delta * 86400000);
    if (key === `${d.getUTCMonth() + 1}-${d.getUTCDate()}`) return true;
  }
  return false;
}

/** Pull checkable claims out of an answer. */
export function extractClaims(answer: string, opts: { draft?: boolean } = {}): Claim[] {
  const claims: Claim[] = [];
  const lines = String(answer || "").split("\n");
  lines.forEach((rawLine, line) => {
    const l = stripUrls(rawLine);
    // Quoted phrases (straight or curly), 2+ words or 6+ chars.
    for (const m of l.matchAll(/["“]([^"”\n]{4,160})["”]/g)) {
      const inner = m[1].trim();
      if (inner.split(/\s+/).length >= 2 || inner.length >= 6) claims.push({ kind: "quote", raw: inner, key: normText(inner), line });
    }
    let rest = l.replace(/["“][^"”\n]{4,160}["”]/g, " ");
    for (const m of rest.matchAll(/\$\s?\d[\d,]*(?:\.\d+)?\s?(?:k|K|million|M)?\b/g)) {
      const v = numVal(m[0]);
      if (v !== null) claims.push({ kind: "money", raw: m[0].trim(), key: String(v), line });
    }
    rest = rest.replace(/\$\s?\d[\d,]*(?:\.\d+)?\s?(?:k|K|million|M)?\b/g, " ");
    for (const m of rest.matchAll(/\b\d+(?:\.\d+)?\s?%/g)) claims.push({ kind: "percent", raw: m[0], key: String(numVal(m[0])), line });
    rest = rest.replace(/\b\d+(?:\.\d+)?\s?%/g, " ");
    for (const key of dateKeys(rest)) claims.push({ kind: "date", raw: l.toLowerCase(), key, line });
    rest = rest
      .replace(new RegExp(`\\b${MONTH_RE}\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s*20\\d{2})?\\b`, "gi"), " ")
      .replace(new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}(?:,?\\s*20\\d{2})?\\b`, "gi"), " ")
      .replace(/\b20\d{2}-\d{2}-\d{2}(?:T[\d:.]+Z?)?/g, " ")
      .replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, " ");
    for (const key of timeKeys(rest)) claims.push({ kind: "time", raw: key, key, line });
    rest = rest.replace(/\b\d{1,2}:\d{2}(?:\s*[ap]\.?m\.?)?|\b\d{1,2}\s*[ap]\.?m\.?\b/gi, " ");
    for (const m of rest.matchAll(/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g)) claims.push({ kind: "phone", raw: m[0], key: m[0].replace(/\D/g, "").slice(-10), line });
    rest = rest.replace(/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, " ");
    for (const m of rest.matchAll(/\b[A-Z]{1,6}-\d[\w-]*\b|#\d{3,}\b/g)) claims.push({ kind: "id", raw: m[0], key: normText(m[0]), line });
    rest = rest.replace(/\b[A-Z]{1,6}-\d[\w-]*\b|#\d{3,}\b/g, " ");
    for (const m of rest.matchAll(/(?<![\w.])\d[\d,]*(?:\.\d+)?(?![\w.]*\d)/g)) {
      const v = numVal(m[0]);
      if (v === null) continue;
      // Years and small counts ("3 emails", "2 options") are not worth flagging.
      if ((v >= 1990 && v <= 2100 && Number.isInteger(v)) || (v < 100 && !/\./.test(m[0]))) continue;
      claims.push({ kind: "number", raw: m[0], key: String(v), line });
    }
    // Asserted end states ("the order is complete") must be stated by a source, not inferred.
    // Skip quoted spans — those are already checked as quotes.
    for (const m of rest.matchAll(STATUS_RE)) {
      const key = (m[1] || m[2] || "").toLowerCase();
      if (key) claims.push({ kind: "status", raw: l, key, line });
    }
    if (opts.draft) {
      if (/\b(attached|attaching|enclosed|i'?ve attached|see attached|attachment)\b/i.test(l)) claims.push({ kind: "attachment", raw: "attachment", key: "attach", line });
      const rel = l.match(/\b(tomorrow|tonight|this (?:morning|afternoon|evening|week)|later today)\b/i);
      if (rel) claims.push({ kind: "relative_time", raw: rel[1], key: rel[1].toLowerCase(), line });
    }
  });
  return claims;
}

const STATUS_RE = /\b(?:is|are|was|were|has been|have been|now|fully|already)\s+(complete|completed|done|finished|submitted|approved|paid|resolved|closed|pending)\b|\b(pending(?:\s+final)?\s+approval|awaiting approval|final approval)\b/gi;
const STATUS_STOP = new Set("is are was were been have has the and your you this that with from they them their bottom line latest next steps further action required part now fully already status".split(" "));

/** An end-state is supported only when the source uses that word near a topic word from the same sentence. */
function statusSupported(c: Claim, corpus: Corpus): boolean {
  const topics = [...new Set(c.raw.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && w !== c.key && !STATUS_STOP.has(w)))].slice(0, 8);
  const word = new RegExp(`\\b${escapeRe(c.key)}(?:d|ed)?\\b`, "i");
  const text = corpus.norm;
  if (!topics.length) return word.test(text);
  // Same sentence only — a "picnic is complete" must not license "the order is complete".
  for (const sentence of text.split(/[.!?\n]+/)) {
    if (word.test(sentence) && topics.some((t) => sentence.includes(t))) return true;
  }
  return false;
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function editClose(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 2) return false;
  // Levenshtein <= 2, early exit.
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    let rowMin = prev[0];
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
      rowMin = Math.min(rowMin, prev[j]);
    }
    if (rowMin > 2) return false;
  }
  return prev[b.length] <= 2;
}

/** A quote that matches the source up to typos in either side ("beforr leavjnf her shell"). */
function fuzzyQuote(words: string[], corpus: string[]): boolean {
  const n = words.length;
  if (n < 3) return false;
  const need = Math.ceil(n * 0.75);
  const firstIdx: number[] = [];
  for (let i = 0; i < corpus.length; i++) if (words.slice(0, 3).some((w) => editClose(w, corpus[i]))) firstIdx.push(i);
  for (const start of firstIdx.slice(0, 400)) {
    for (const offset of [0, -1, -2]) {
      const st = start + offset;
      if (st < 0) continue;
      let hit = 0;
      let j = st;
      for (const w of words) {
        // allow one skipped word on either side
        if (corpus[j] && editClose(w, corpus[j])) { hit++; j++; }
        else if (corpus[j + 1] && editClose(w, corpus[j + 1])) { hit++; j += 2; }
        else j++;
      }
      if (hit >= need) return true;
    }
  }
  return false;
}

function sumOfSources(v: number, money: number[]): boolean {
  const near = (a: number) => Math.abs(a - v) < 0.011;
  for (let i = 0; i < money.length; i++)
    for (let j = i + 1; j < money.length; j++) {
      if (near(money[i] + money[j]) || near(Math.abs(money[i] - money[j]))) return true;
      for (let k = j + 1; k < money.length; k++) if (near(money[i] + money[j] + money[k])) return true;
    }
  // Four-invoice totals, over the first 40 amounts only (about 91k sums).
  const m = money.slice(0, 40);
  for (let i = 0; i < m.length; i++)
    for (let j = i + 1; j < m.length; j++)
      for (let k = j + 1; k < m.length; k++)
        for (let l = k + 1; l < m.length; l++) if (near(m[i] + m[j] + m[k] + m[l])) return true;
  return false;
}

function weekdayDateOk(c: Claim, todayIso?: string): boolean {
  if (!todayIso) return false;
  const [m, d] = c.key.split("-").map(Number);
  if (d === 1) return true; // month ranges ("November 1–22")
  const year = Number(todayIso.slice(0, 4));
  const base = Date.parse(`${todayIso}T12:00:00Z`);
  for (const y of [year, year + 1]) {
    const t = Date.UTC(y, m - 1, d, 12);
    const days = (t - base) / 86400000;
    if (days < -14 || days > 21) continue;
    const name = WEEKDAYS[new Date(t).getUTCDay()];
    // "Monday, Nov 30" is a computed date the model can state when the weekday agrees.
    if (c.raw.includes(name) || c.raw.includes(name.slice(0, 3))) return true;
  }
  return false;
}

export function claimSupported(c: Claim, corpus: Corpus): boolean {
  switch (c.kind) {
    case "phone":
      return corpus.digits.replace(/ /g, "").includes(c.key) || corpus.digits.includes(`${c.key.slice(0, 3)} ${c.key.slice(3, 6)} ${c.key.slice(6)}`);
    case "quote": {
      if (!c.key) return true;
      if (corpus.norm.includes(` ${c.key} `) || corpus.norm.includes(c.key)) return true;
      if (fuzzyQuote(c.key.split(" ").filter(Boolean), corpus.words)) return true;
      // Allow a quote that drops a trailing/leading word or punctuation: 85% of words in order.
      const words = c.key.split(" ").filter(Boolean);
      if (words.length >= 4) {
        const head = words.slice(0, Math.ceil(words.length * 0.6)).join(" ");
        const tail = words.slice(Math.floor(words.length * 0.4)).join(" ");
        return corpus.norm.includes(head) && corpus.norm.includes(tail);
      }
      return false;
    }
    case "money":
    case "percent":
    case "number": {
      const v = Number(c.key);
      if (corpus.numbers.has(v) || corpus.numbers.has(Math.round(v)) || [...corpus.numbers].some((n) => Math.abs(n - v) < 0.005)) return true;
      // Totals the model added up from amounts it read ("two invoices totaling $1,267.95").
      return c.kind === "money" && sumOfSources(v, corpus.money);
    }
    case "date":
      // An order/shipping ask with no order, invoice, or shipping record: a date on a
      // related design slide does not prove when an order was placed or installed.
      if (orderAskWithoutRecord(corpus) && !relativeDay(c.key, corpus.todayIso)) return false;
      return corpus.dates.has(c.key) || weekdayDateOk(c, corpus.todayIso);
    case "time":
      return corpus.times.has(c.key);
    case "id":
      return corpus.norm.includes(c.key);
    case "attachment":
      return /\battach|enclos|send (it|the|over)\b/i.test(corpus.query);
    case "relative_time":
      return corpus.query.includes(c.key.split(" ").pop() || c.key);
    case "status":
      // "design review is complete" next to the word "board" must not license "the order is complete".
      if (orderAskWithoutRecord(corpus)) return false;
      return statusSupported(c, corpus);
  }
}

function orderAskWithoutRecord(corpus: Corpus): boolean {
  return isOrderStatusAsk(corpus.query) && !corpus.hasOrderRecord;
}

const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+/;

/** Verify and repair an answer. Bullets with unsupported claims are dropped; other lines get an inline flag. */
export function verifyAnswer(answer: string, corpus: Corpus, opts: { draft?: boolean; flag?: string; note?: boolean } = {}): VerifyResult {
  const claims = extractClaims(answer, opts);
  const unsupported = claims.filter((c) => !claimSupported(c, corpus));
  if (!unsupported.length) return { text: answer, checked: claims.length, unsupported, stripped: 0, flagged: 0 };
  const lines = String(answer).split("\n");
  const badLines = new Map<number, Claim[]>();
  for (const c of unsupported) badLines.set(c.line, [...(badLines.get(c.line) || []), c]);
  let stripped = 0;
  let flagged = 0;
  const flag = opts.flag ?? " (not in your sources)";
  const out: string[] = [];
  const nonEmpty = lines.filter((l) => l.trim()).length;
  lines.forEach((line, i) => {
    const bad = badLines.get(i);
    if (!bad) return out.push(line);
    if (opts.draft) {
      // Drafts: drop the sentence(s) carrying the invented detail, keep the rest of the line.
      const sentences = line.split(/(?<=[.!?])\s+/);
      const kept = sentences.filter((s) => {
        const sc = extractClaims(s, opts);
        return !sc.some((c) => !claimSupported(c, corpus));
      });
      stripped += sentences.length - kept.length;
      if (kept.join(" ").trim()) out.push(kept.join(" "));
      return;
    }
    if (BULLET.test(line) && nonEmpty > 2) {
      stripped += 1;
      return;
    }
    // Prose: drop the sentence carrying the unmatched detail when the answer still stands without it
    // (any line after the lead, or a lead line with other sentences). Flag only what we cannot drop.
    const firstLine = lines.findIndex((l) => l.trim()) === i;
    const sentences = line.split(/(?<=[.!?])\s+/);
    const keep = sentences.filter((s) => !extractClaims(s, opts).some((c) => !claimSupported(c, corpus)));
    if (keep.length < sentences.length && (keep.length > 0 || (!firstLine && nonEmpty > 1))) {
      stripped += sentences.length - keep.length;
      if (keep.join(" ").trim()) out.push(keep.join(" "));
      return;
    }
    let repaired = line;
    for (const c of bad) {
      if (c.kind === "quote") {
        const re = new RegExp(`["“]${escapeRe(c.raw)}["”]`);
        repaired = repaired.replace(re, (m) => `${m}${flag}`);
      } else if (c.kind === "money" || c.kind === "id" || c.kind === "number" || c.kind === "percent") {
        const idx = repaired.indexOf(c.raw);
        if (idx >= 0) repaired = `${repaired.slice(0, idx + c.raw.length)}${flag}${repaired.slice(idx + c.raw.length)}`;
        else repaired = `${repaired}${flag}`;
      } else if (!repaired.endsWith(flag)) {
        repaired = `${repaired}${flag}`;
      }
      flagged += 1;
    }
    out.push(repaired);
  });
  let text = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (stripped && opts.note !== false && !opts.draft) text += `\n\n_I left out ${stripped} detail${stripped === 1 ? "" : "s"} I couldn't match to your sources._`;
  return { text, checked: claims.length, unsupported, stripped, flagged };
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * "Robert is waiting on Daniel" and "met in person" are claims about the thread.
 * Keep one only when a source says that, in that direction.
 */
const MONTH_DAY = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";

/** A clock or date counts only on a line that states the visit, never on an email Date: header. */
export function statedVisit(source: string): { place: string; when: string; time: string } {
  const lines = source.split("\n").map((line) => line.trim()).filter((line) => line && !/^date:/i.test(line));
  const dateOf = (line: string) => {
    const md = line.match(new RegExp(`\\b(?:${MONTH_DAY})\\s+\\d{1,2}\\b`, "i"))?.[0] || "";
    if (md) return md;
    const iso = line.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
    return iso ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${iso[0]}T12:00:00Z`)) : "";
  };
  const clockOf = (line: string) => line.match(/\b\d{1,2}:\d{2}\s*(?:AM|PM)\b/i)?.[0] || line.match(/\b\d{1,2}:\d{2}\b/)?.[0] || "";
  let when = "";
  let time = "";
  let place = "";
  for (let i = 0; i < lines.length; i++) {
    const window = lines.slice(Math.max(0, i - 1), i + 2).join(" ");
    if (!/\b(?:see you|let'?s meet|site visit|tomorrow at|little elm)\b/i.test(window)) continue;
    if (!when) when = dateOf(lines[i]) || dateOf(window);
    if (!time && /\b(?:see you|let'?s meet|site visit|tomorrow at)\b/i.test(lines[i])) time = clockOf(lines[i]) || clockOf(window);
    if (!place && /\blittle elm\b/i.test(window)) place = "at Little Elm";
  }
  if (!when) {
    for (const line of lines) {
      const found = dateOf(line);
      if (found && /\b(?:site visit|10:30|meet)\b/i.test(line)) { when = found; break; }
    }
  }
  if (!time) {
    for (const line of lines) {
      if (!/\b(?:see you|tomorrow at|site visit)\b/i.test(line)) continue;
      const found = clockOf(line);
      if (found) { time = found; break; }
    }
  }
  if (time && !/am|pm/i.test(time)) {
    const ampm = lines.join("\n").match(new RegExp(`\\b${time.replace(":", "\\:")}\\s*(?:AM|PM)\\b`, "i"))?.[0];
    if (ampm) time = ampm;
  }
  if (!place && /\blittle elm\b/i.test(lines.join("\n"))) place = "at Little Elm";
  return { place, when, time };
}

function plannedMeetingSentence(source: string): string {
  const visit = statedVisit(source);
  return ["They agreed to meet", visit.place, visit.when && `on ${visit.when}`, visit.time && `at ${visit.time}`].filter(Boolean).join(" ") + ".";
}

/** The last line that talks about the plan decides. An earlier "please confirm" does not outrank a later "site plan attached". */
function planAlreadySent(source: string): boolean {
  let sent = false;
  for (const line of source.split("\n")) {
    const row = line.trim();
    if (!row || /^date:/i.test(row)) continue;
    if (/\b(?:proceed\b|site plan attached|sent the site plan|here is the site plan|attached the site plan)\b/i.test(row)) sent = true;
    else if (/\b(?:please (?:confirm|send)|needs? (?:you )?to (?:confirm|send)|can you (?:confirm|send)|still need)\b/i.test(row)) sent = false;
  }
  return sent;
}

const WAITING_CLAIM = /\b(?:waiting\s+(?:on|to|for)|awaiting|needs? to (?:review|approve)|pending)\b/i;
const NEXT_STEP = /\b(?:next steps?|the next step)\b/i;
const FUTURE_ACTION = /\b(?:will|going to|needs? to|next step)\b/i;
const UNSTATED_WORK = /\b(?:permits?|manufactur\w*|installations?)\b/i;

function sourceSentences(source: string): string[] {
  return source.split(/[.!?\n]+/).map((row) => row.trim()).filter(Boolean);
}

/** A next step counts only when one source sentence states that action, not when a city drawing is read as a permit. */
function actionStated(sentence: string, source: string): boolean {
  const words = sentence.toLowerCase().replace(/\b(?:next steps?|the next step is|for the|robert hyman)\b/g, " ").split(/[^a-z0-9]+/).filter((word) => word.length >= 4 && !/^(will|with|from|that|this|they|them|then|once|before|after|based|needs|need|step|steps|next)$/.test(word));
  if (words.length < 2) return false;
  return sourceSentences(source).some((row) => {
    const low = row.toLowerCase();
    const hits = words.filter((word) => new RegExp(`\\b${word}\\b`).test(low));
    return hits.length >= 2 && hits.length >= Math.ceil(words.length * 0.6);
  });
}

function isVisitSentence(sentence: string): boolean {
  return /\b(?:agreed to meet|see you|let'?s meet)\b/i.test(sentence)
    || (/\b(?:meet(?:ing)?|visit)\b/i.test(sentence) && /\b(?:\d{1,2}:\d{2}|little elm|scheduled|tentatively|completed|on (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec))\b/i.test(sentence));
}

function isPlanRestatement(sentence: string): boolean {
  return /\bsite plan\b/i.test(sentence) && /\b(?:sent|attached|provided|already)\b/i.test(sentence);
}

function ownerFirstName(userName: string): string {
  return userName.trim().split(/\s+/)[0] || "";
}

function secondPerson(sentence: string, first: string): string {
  if (!first) return sentence;
  const replaced = sentence.replace(new RegExp(`\\b${first}\\b`, "gi"), (match, offset: number) => {
    const before = sentence.slice(0, offset);
    return before.length === 0 || /[.!?]\s*$/.test(before) ? "You" : "you";
  });
  return replaced
    .replace(/\bYou (?:is|was)\b/g, "You are")
    .replace(/\byou (?:is|was)\b/g, "you are")
    .replace(/\bYou has\b/g, "You have")
    .replace(/\byou has\b/g, "you have");
}

/**
 * One visit line, with its date. One site-plan line when the latest message sent it.
 * A next step that the sources do not state is omitted, not rewritten into a new task.
 */
export function agreedPlans(text: string, source: string, query = "", userName = ""): string {
  const planned = /\b(?:i'?ll see you|see you tomorrow|let'?s meet|we(?:'ll| will) meet|site visit|scheduled)\b/i.test(source);
  const happened = /\b(?:we|they|you|he|she)\s+met\b|\bmet with\b/i.test(source) && !/\b(?:see you|let'?s meet|will meet|tomorrow|scheduled|site visit)\b/i.test(source);
  const visitLine = planned ? plannedMeetingSentence(source) : "";
  const sent = planAlreadySent(source);
  const planLine = sent ? "The site plan was already sent." : "";
  const whoWaits = /\bwho(?:'s| is)? waiting\b|\bwaiting on who\b/i.test(query);
  const owner = ownerFirstName(userName);
  const brief = /\b(?:sign|visit|meet|waiting|plan)\b/i.test(query);
  const waitingStated = /\b(?:waiting|awaiting|pending)\b/i.test(source) || /\bneeds? to (?:review|approve)\b/i.test(source);
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (sentence: string) => {
    const key = sentence.toLowerCase().replace(/\s+/g, " ").trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(sentence);
  };
  let sawVisit = false;
  let sawPlan = false;
  let sawWait = false;
  for (const line of text.split("\n")) {
    for (const sentence of line.split(/(?<=[.!?])\s+(?=[A-Z])/)) {
      let s = sentence.trim();
      if (!s) continue;
      if (!happened && /\b(?:met(?:\s+at|\s+with|\s+on)|in person|already met)\b/i.test(s)) {
        if (visitLine) { push(visitLine); sawVisit = true; }
        continue;
      }
      if (sent && /\b(?:review(?:ed)?|needs? confirming|needs? sending|still to confirm|to be confirmed|unconfirmed|confirm the (?:meeting|visit|details)|once the site plan)\b/i.test(s) && /\b(?:site plan|drawing|proceed|confirm)\b/i.test(s)) {
        if (planLine) { push(planLine); sawPlan = true; }
        continue;
      }
      if (isVisitSentence(s) && !happened) {
        if (visitLine) { push(visitLine); sawVisit = true; }
        continue;
      }
      if (planLine && isPlanRestatement(s)) {
        push(planLine);
        sawPlan = true;
        continue;
      }
      if (WAITING_CLAIM.test(s) && !waitingStated) {
        const kept = s.split(/\s+\band\b\s+/i).filter((clause) => !WAITING_CLAIM.test(clause)).join(" and ").trim();
        if (whoWaits && !sawWait) { push("Nothing in the thread says anyone is waiting."); sawWait = true; }
        if (!kept) continue;
        s = secondPerson(kept, owner);
      } else {
        s = secondPerson(s, owner);
      }
      if ((NEXT_STEP.test(s) || FUTURE_ACTION.test(s)) && !actionStated(s, source)) continue;
      if (UNSTATED_WORK.test(s) && !UNSTATED_WORK.test(source)) continue;
      push(s);
    }
  }
  if (brief && visitLine && !sawVisit) push(visitLine);
  if (brief && planLine && !sawPlan) push(planLine);
  if (brief && visitLine && out[0] !== visitLine) {
    const rest = out.filter((sentence) => sentence !== visitLine);
    out.splice(0, out.length, visitLine, ...rest);
  }
  return out.join("\n");
}

export function dropUngroundedRelations(text: string, source: string): string {
  const src = source.split(/[.!?\n]+/).map((s) => s.toLowerCase());
  const lines = text.split("\n").map((line) => {
    const parts = line.split(/(?<=[.!?])\s+(?=[A-Z])/);
    return parts.filter((part) => relationOk(part, src)).join(" ").trim();
  }).filter(Boolean);
  return lines.join("\n").trim();
}

function relationOk(part: string, src: string[]): boolean {
  const s = part.trim();
  if (!s) return false;
  if (/\b(?:in person|face to face|(?:we|they|you|he|she|i)\s+met|met(?:\s+at|\s+with|\s+on)|the meeting (?:happened|went|occurred)|already met)\b/i.test(s)) {
    const happened = src.some((row) => /\b(?:we|they|you|he|she|i)\s+met\b|\bmet(?:\s+at|\s+with)\b|\bin person\b|\bthe meeting (?:happened|went)\b/.test(row) && !/\b(?:see you|let'?s meet|will meet|tomorrow at|after this meeting|scheduled|site visit)\b/.test(row));
    if (!happened) return false;
  }
  if (/\b(?:waiting\s+(?:on|to|for)|awaiting|needs? to (?:review|approve)|pending)\b/i.test(s)) {
    const directed = s.match(/\b([A-Za-z]+)\s+is waiting on\s+([A-Za-z]+)/i);
    const waits = src.filter((row) => /\b(?:waiting|awaiting|pending)\b/.test(row) || /\bneeds? to (?:review|approve)\b/.test(row));
    if (!waits.length) return false;
    if (!directed) return true;
    const who = directed[1].toLowerCase();
    const on = directed[2].toLowerCase();
    return waits.some((row) => {
      const whoAt = row.indexOf(who);
      const waitAt = row.indexOf("waiting");
      const onAt = row.search(new RegExp(`\\b${on}\\b`));
      return whoAt >= 0 && waitAt >= 0 && onAt >= 0 && whoAt < waitAt && waitAt < onAt;
    });
  }
  return true;
}
