/** Local UI caches are only valid for the cookie-verified browser session.
 * Do not preserve unbound caches from older releases or across pairing. */
export const CACHE_OWNER = "hatch-cache-owner-v1";
const PRIVATE_KEYS = new Set([
  "hatch-transcripts", "hatch-pending-jobs", "hatch-extra-agents", "hatch-seen",
  "hatch-account", "hatch-email", "hatch-ethics", "hatch-tz", "hatch-tz-auto",
  "hatch_os_thread", "hatch_os_threads", "hatch_os_room",
]);
export function clearPrivateBrowserCache(storage: Storage) {
  for (let index = storage.length - 1; index >= 0; index--) {
    const key = storage.key(index);
    if (key && (PRIVATE_KEYS.has(key) || key.startsWith("hatch-ethics-"))) storage.removeItem(key);
  }
}
export function bindBrowserCache(storage: Storage, owner: string) {
  if (!owner) throw new Error("Session verification required.");
  if (storage.getItem(CACHE_OWNER) !== owner) {
    clearPrivateBrowserCache(storage);
    storage.setItem(CACHE_OWNER, owner);
  }
}
export function browserCacheOwner(): string {
  if (typeof window === "undefined") return "";
  return localStorage.getItem("hatch_os_paired") === "1" ? localStorage.getItem(CACHE_OWNER) || "" : "";
}
export function isCurrentBrowserCache(owner: string) {
  return Boolean(owner && owner === browserCacheOwner());
}
