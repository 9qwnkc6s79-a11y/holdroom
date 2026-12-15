import { createHash } from "node:crypto";

type Account = { id: string; email?: string };
type GoogleRef = { kind: "mail" | "drive"; accountKey?: string; legacyIndex?: number; itemId: string; mime?: string };

/** References are opaque to the client/model and tied to the saved account, not its array position. */
function accountKey(account: Account): string {
  return createHash("sha256").update(account.id).digest("hex").slice(0, 20);
}

export function googleMailRef(account: Account, threadId: string): string {
  return `g@${accountKey(account)}:${threadId}`;
}
export function googleDriveRef(account: Account, fileId: string, mime = ""): string {
  return `d@${accountKey(account)}:${fileId}:${mime}`;
}

export function parseGoogleRef(ref: string): GoogleRef | undefined {
  const mail = /^g(?:@([a-f0-9]{20})|(\d+)):([^:\s]+)$/.exec(ref);
  if (mail) return {kind:"mail",accountKey:mail[1],legacyIndex:mail[1] ? undefined : Number(mail[2]),itemId:mail[3]};
  const drive = /^d(?:@([a-f0-9]{20})|(\d*)):([^:\s]+):(.*)$/.exec(ref);
  if (drive) return {kind:"drive",accountKey:drive[1],legacyIndex:drive[1] ? undefined : Number(drive[2]),itemId:drive[3],mime:drive[4]};
}

/** Never silently switch mailboxes after an account expires, is removed or reorders. */
export function selectGoogleAccount<T extends Account>(
  accounts: readonly T[],
  opts: { ref?: string; accountEmail?: string; allAccountsAvailable?: boolean } = {},
): T | undefined {
  const complete = opts.allAccountsAvailable !== false;
  const parsed = opts.ref ? parseGoogleRef(opts.ref) : undefined;
  if (opts.ref && !parsed) return;
  const email = opts.accountEmail?.trim().toLowerCase();
  if (parsed?.accountKey) {
    const matches = accounts.filter(a => accountKey(a) === parsed.accountKey);
    return matches.length === 1 && (!email || matches[0].email?.toLowerCase() === email) ? matches[0] : undefined;
  }
  if (email) {
    const matches = accounts.filter(a => a.email?.toLowerCase() === email);
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (parsed) {
    // Old references were position-based. With multiple or unavailable accounts
    // the old position is not a trustworthy identity: require a new search.
    return complete && accounts.length === 1 && parsed.legacyIndex === 0 ? accounts[0] : undefined;
  }
  return complete ? accounts[0] : undefined;
}

export function resolveGmailThreadId(explicit?: string, ref?: string): {ok: true; threadId?: string} | {ok: false} {
  const id = explicit?.trim() || undefined;
  const parsed = ref ? parseGoogleRef(ref) : undefined;
  if (ref && parsed?.kind !== "mail") return {ok:false};
  if (id && parsed && id !== parsed.itemId) return {ok:false};
  return {ok:true,threadId:id || parsed?.itemId};
}
