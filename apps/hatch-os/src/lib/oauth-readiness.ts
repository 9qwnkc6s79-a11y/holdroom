// Restricted metadata-only probes for the same read APIs used by Hatch.
const probes = {
  google: [
    ["Gmail", "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&fields=resultSizeEstimate"],
    ["Drive", "https://www.googleapis.com/drive/v3/files?pageSize=1&fields=nextPageToken"],
    ["Google Calendar", "https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=1&fields=nextPageToken"],
  ],
  microsoft: [
    ["Outlook", "https://graph.microsoft.com/v1.0/me/messages?$top=1&$select=id"],
    ["OneDrive", "https://graph.microsoft.com/v1.0/me/drive/root/children?$top=1&$select=id"],
    ["Outlook Calendar", "https://graph.microsoft.com/v1.0/me/calendar/events?$top=1&$select=id"],
  ],
} as const;

export async function checkOAuthReadiness(
  kind: keyof typeof probes,
  access: {
    accounts: readonly { accessToken: string }[];
    errors: readonly { needsReconnect?: boolean; reason: string }[];
  },
  request: typeof fetch = fetch,
): Promise<string> {
  if (!access.accounts.length && !access.errors.length) throw new Error("That app is not connected.");
  const problems = new Set<string>(access.errors.map((error) => error.needsReconnect
    ? "A saved account needs to be reconnected."
    : error.reason === "timeout" ? "A saved account timed out during token refresh."
      : "A saved account could not refresh its connection."));
  const passed = new Map<string, number>();
  // Test accounts sequentially to avoid a burst of requests; all three
  // service calls for an account share a bounded deadline for the whole test.
  const signal = AbortSignal.timeout(8_000);
  for (const { accessToken } of access.accounts) {
    await Promise.all(probes[kind].map(async ([service, url]) => {
      try {
        const response = await request(url, {
          headers: { Authorization: `Bearer ${accessToken}` },
          method: "GET",
          redirect: "error",
          cache: "no-store",
          signal,
        });
        void response.body?.cancel().catch(() => {});
        if (response.ok) {
          passed.set(service, (passed.get(service) ?? 0) + 1);
          return;
        }
        const reason = response.status === 401 ? "sign-in rejected; reconnect your account"
          : response.status === 403 ? "read permission denied; check the account's access"
          : response.status === 429 ? "rate limited; try again later"
          : response.status === 404 ? "service or mailbox not found"
          : `provider returned HTTP ${response.status}`;
        problems.add(`${service}: ${reason}.`);
      } catch {
        problems.add(`${service}: ${signal.aborted ? "test timed out" : "could not reach the provider"}.`);
      }
    }));
  }
  const verified = probes[kind].map(([service]) => service).filter((service) => passed.has(service));
  const successes = verified.length ? `Read access verified: ${verified.join(", ")}${problems.size && access.accounts.length + access.errors.length > 1 ? " (on at least one account)" : ""}.` : "";
  if (problems.size) throw new Error([successes, ...problems].filter(Boolean).join(" "));
  return successes;
}
