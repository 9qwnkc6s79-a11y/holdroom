/** Real metadata-only recency lookups. No subject, sender, file name or content is fetched. */
export type RecentMetadataRequest = {
  provider: "gmail" | "drive";
  todayOnly: boolean;
  inboxOnly: boolean;
};
export type RecentMetadataResult =
  | { ok: true; timestamp: number | null }
  | { ok: false; needsReconnect?: boolean; timedOut?: boolean };

export function detectRecentMetadata(raw: string): RecentMetadataRequest | undefined {
  // Require an explicit metadata-only answer and an unqualified latest-item request.
  // A topical, sender-specific, comparison or content request still uses normal agent tools.
  const question = raw.split(/[.!?\n]/, 1)[0].toLowerCase();
  const onlyTime = /\b(?:only|just)\s+(?:give\s+me\s+|tell\s+me\s+|its\s+|the\s+|me\s+)*(?:received\s+|receipt\s+|modification\s+|modified\s+)?(?:date(?:\s+and\s+time)?|time(?:stamp)?)\s*(?:[.!?]|$)/i.test(raw);
  const asksWhen = /^\s*when\b/.test(question);
  if (!onlyTime && !asksWhen) return;
  if (/\b(?:from|about|subject|named|called|containing|with|for|between|before|after|yesterday|last week|send|draft|reply|delete|share|compare|summari[sz]e|attach)\b/.test(question)) return;
  const recent = /\b(?:latest|most recent(?:ly)?|newest|last)\b/.test(question);
  if (!recent) return;
  if (/\bgmail\b/.test(question) && /\b(?:email|mail|message|inbox)\b/.test(question) && !/\b(?:drive|file|document)\b/.test(question)) {
    return { provider: "gmail", todayOnly: /\btoday\b/.test(question), inboxOnly: /\binbox\b/.test(question) };
  }
  if (/\b(?:google\s+)?drive\b/.test(question) && /\b(?:file|document)\b/.test(question) && /\b(?:modified|modification|updated)\b/.test(raw.toLowerCase()) && !/\b(?:email|gmail|folder)\b/.test(question)) {
    return { provider: "drive", todayOnly: /\btoday\b/.test(question), inboxOnly: false };
  }
}

type Access = { accounts: readonly { accessToken: string }[]; errors: readonly { needsReconnect?: boolean; reason: string }[] };
type JsonRead<T> = { ok: true; data: T } | { ok: false; needsReconnect?: boolean; timedOut?: boolean };

export async function lookupRecentMetadata(input: RecentMetadataRequest, access: Access, request: typeof fetch = fetch): Promise<RecentMetadataResult> {
  if (access.errors.length || !access.accounts.length) return {
    ok: false, needsReconnect: !access.accounts.length || access.errors.some(e => e.needsReconnect), timedOut: access.errors.some(e => e.reason === "timeout"),
  };
  const signal = AbortSignal.timeout(12_000);
  async function json<T>(url: URL, token: string): Promise<JsonRead<T>> {
    try {
      const response = await request(url, { headers: { Authorization: `Bearer ${token}` }, signal, cache: "no-store", redirect: "error" });
      if (!response.ok) return { ok: false, needsReconnect: response.status === 401 || response.status === 403 };
      const data = await response.json() as T | null;
      return data ? { ok: true, data } : { ok: false };
    } catch { return { ok: false, timedOut: signal.aborted }; }
  }
  async function one(token: string): Promise<RecentMetadataResult> {
    if (input.provider === "gmail") {
      // Gmail message lists are newest first; internalDate is the provider's received timestamp.
      // https://developers.google.com/workspace/gmail/api/guides/list-messages
      const list = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
      list.searchParams.set("maxResults", "1");
      list.searchParams.set("q", input.inboxOnly ? "in:inbox" : "-in:sent -in:drafts");
      list.searchParams.set("fields", "messages(id),nextPageToken");
      const found = await json<{ messages?: { id?: string }[]; nextPageToken?: string }>(list, token);
      if (!found.ok) return found;
      const id = found.data.messages?.[0]?.id;
      if (!id) return found.data.nextPageToken ? { ok: false } : { ok: true, timestamp: null };
      const get = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}`);
      get.searchParams.set("format", "metadata");
      get.searchParams.set("fields", "internalDate");
      const message = await json<{ internalDate?: string }>(get, token);
      if (!message.ok) return message;
      const time = Number(message.data.internalDate);
      return Number.isFinite(time) && time > 0 ? { ok: true, timestamp: time } : { ok: false };
    }
    // Drive supports explicit modifiedTime sorting, and partial responses can exclude names and contents.
    const list = new URL("https://www.googleapis.com/drive/v3/files");
    list.searchParams.set("q", "trashed = false and mimeType != 'application/vnd.google-apps.folder'");
    list.searchParams.set("orderBy", "modifiedTime desc");
    list.searchParams.set("pageSize", "1");
    list.searchParams.set("fields", "files(modifiedTime),nextPageToken,incompleteSearch");
    const found = await json<{ files?: { modifiedTime?: string }[]; nextPageToken?: string; incompleteSearch?: boolean }>(list, token);
    if (!found.ok) return found;
    if (found.data.incompleteSearch) return { ok: false };
    const file = found.data.files?.[0];
    if (!file) return found.data.nextPageToken ? { ok: false } : { ok: true, timestamp: null };
    const time = Date.parse(file.modifiedTime || "");
    return Number.isFinite(time) ? { ok: true, timestamp: time } : { ok: false };
  }
  const results: RecentMetadataResult[] = [];
  for (let i = 0; i < access.accounts.length; i += 4) {
    results.push(...await Promise.all(access.accounts.slice(i, i+4).map(a => one(a.accessToken))));
  }
  const failure = results.find(r => !r.ok);
  if (failure) return failure; // Never assert a global latest item if an account failed.
  const timestamps = results.flatMap(r => r.ok && r.timestamp !== null ? [r.timestamp] : []);
  return { ok: true, timestamp: timestamps.length ? Math.max(...timestamps) : null };
}
