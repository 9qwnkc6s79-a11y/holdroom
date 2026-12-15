import assert from "node:assert/strict";
import test from "node:test";
import { checkOAuthReadiness } from "./oauth-readiness.ts";

const connected = { accounts: [{ accessToken: "test-token" }], errors: [] };

test("Google and Microsoft test all three read services, even on empty accounts", async () => {
  for (const kind of ["google", "microsoft"] as const) {
    const urls: string[] = [];
    const response = await checkOAuthReadiness(kind, connected, async (url, init) => {
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-token");
      assert.ok(init?.signal);
      urls.push(String(url));
      return new Response("{}");
    });
    assert.equal(urls.length, 3);
    assert.equal(new Set(urls).size, 3);
    assert.match(response, kind === "google" ? /Gmail, Drive, Google Calendar/ : /Outlook, OneDrive, Outlook Calendar/);
  }
});

test("partial provider failure is actionable and provider details are not disclosed", async () => {
  await assert.rejects(
    checkOAuthReadiness("google", connected, async (url) => {
      if (String(url).includes("/drive/")) return new Response("sensitive body", { status: 403 });
      if (String(url).includes("/calendar/")) return new Response("sensitive body", { status: 401 });
      return new Response("{}");
    }),
    (error: Error) => {
      assert.match(error.message, /Read access verified: Gmail/);
      assert.match(error.message, /Drive: read permission denied/);
      assert.match(error.message, /Google Calendar: sign-in rejected; reconnect/);
      assert.doesNotMatch(error.message, /sensitive body|test-token/);
      return true;
    },
  );
});

test("refresh failures are distinguished without calling the provider read services", async () => {
  const unused = async () => { throw new Error("must not fetch"); };
  await assert.rejects(checkOAuthReadiness("google", {accounts: [], errors: []}, unused), /not connected/);
  await assert.rejects(checkOAuthReadiness("google", {accounts: [], errors: [{reason: "timeout"}]}, unused), /timed out during token refresh/);
  await assert.rejects(checkOAuthReadiness("microsoft", {accounts: [], errors: [{reason: "expired", needsReconnect: true}]}, unused), /reconnected/);
});
