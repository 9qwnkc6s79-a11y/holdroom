const TITLE_STOP = new Set([
  "the", "and", "for", "from", "with", "this", "that", "your", "you", "our", "my",
  "email", "mail", "file", "files", "thread", "message", "updated", "update",
  "invitation", "fwd", "fw", "re",
]);

function normalize(text: string): string {
  return String(text || "")
    .toLowerCase()
    .replace(/['’]/g, "'")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function answerCites(answer: string, item: { title?: string; url?: string; text?: string }): boolean {
  const raw = String(answer || "");
  const hay = normalize(raw);
  if (!hay) return false;
  if (item.url && raw.includes(item.url)) return true;
  const title = normalize(item.title || "").replace(/^(re|fw|fwd)\s+/, "");
  if (title.length >= 8 && hay.includes(title)) return true;
  if (title.length >= 4 && /\b(?:pdf|docx|xlsx|md|txt|png|jpeg|jpg)\b/.test(title) && hay.includes(title)) return true;
  const titleTokens = title.split(" ").filter((word) => word.length >= 4 && !TITLE_STOP.has(word) && !/^\d{1,3}$/.test(word));
  if (titleTokens.length >= 2 && titleTokens.filter((word) => hay.includes(word)).length >= 2) return true;
  const body = normalize((item.text || "").slice(0, 8000));
  if (!body) return false;
  const quotes = [...raw.matchAll(/[“"']([^”"']{8,80})[”"']/g)].map((match) => normalize(match[1]));
  return quotes.some((quote) => quote.length >= 8 && body.includes(quote));
}

/** Chips only for sources the reply actually names. */
export function citedSources<T extends { file: string; url?: string; snippet?: string }>(answer: string, sources: T[] | null | undefined): T[] {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const source of sources || []) {
    if (!answerCites(answer, { title: source.file, url: source.url, text: source.snippet })) continue;
    const key = `${source.url || ""}|${source.file}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(source);
  }
  return kept.slice(0, 4);
}
