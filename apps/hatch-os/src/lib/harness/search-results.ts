import type { SearchResult } from "./engine.ts";

/** A failed or incompletely searched source must remain distinguishable from a
 * complete, successful empty result, even when another account returned hits. */
export function combineSearchResults(results: SearchResult[]): SearchResult {
  const successful = results.filter(result => result.ok);
  if (!successful.length) return results[0] || { ok: false, hits: [], error: "No applicable connector is linked." };
  const incomplete = results.find(result => !result.ok || result.note);
  const hits = successful.flatMap(result => result.hits);
  const note = incomplete ? incomplete.note || (incomplete.needsReconnect ? "One connector needs to be reconnected." : incomplete.timedOut ? "One connector timed out." : "One connector did not complete the search.") : undefined;
  return {ok:true,hits,note};
}
