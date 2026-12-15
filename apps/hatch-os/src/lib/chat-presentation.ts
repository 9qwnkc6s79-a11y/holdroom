import type { Source } from "./types.ts";
import { answerUsesSource } from "./harness/citations.ts";

/** The harness status is authoritative; older responses only have note. */
export function chatProgress(payload: { status?: string; note?: string }): string {
  const status = (payload.status || "").trim();
  const note = (payload.note || "").trim();
  // The job scheduler knows whether inference is actually running. Do not
  // hide a queue/worker/capacity state behind a generic harness phase.
  if (/warming up|waiting (?:in|for)|checking the firm model status|stopping/i.test(note)) return note;
  return status || note || "Thinking…";
}

export function webComposerControls(text: string, attachmentCount: number) {
  const typing = Boolean(text.trim());
  return { showMic: !typing, showSend: typing || attachmentCount > 0 };
}

/** Match the mobile client: don't display a retrieved-but-unused reference. */
export function visibleChatSources(answer: string, sources: Source[] | undefined): (Source & { url: string })[] {
  const seen = new Set<string>();
  return (sources || [])
    .filter((src): src is Source & { url: string } => Boolean(src.url && /^https?:\/\//i.test(src.url)))
    .filter(src => answerUsesSource(answer, { title: src.file, url: src.url, text: src.snippet }))
    .filter(src => {
      if (seen.has(src.url)) return false;
      seen.add(src.url);
      return true;
    }).slice(0, 4);
}

/** Give the person an honest elapsed time without replacing the current step. */
export function elapsedChatProgress(note: string, startedAt: number, now = Date.now()): string {
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (elapsed < 12) return note || "Thinking…";
  const mins = Math.floor(elapsed / 60);
  const secs = String(elapsed % 60).padStart(2, "0");
  return `${note || "Thinking…"} · ${mins}:${secs}`;
}
