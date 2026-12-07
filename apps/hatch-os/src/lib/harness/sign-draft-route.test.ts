import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

process.env.HATCH_ROUTE_REPLAY = "1";
process.env.HATCH_DRAFT_DEBUG = "1";
process.env.HATCH_SESSION_SECRET = "test-session-secret-for-unit-tests";
process.env.HATCH_BETA_DIR = "/tmp/hatch-sign-draft-route";

register("./alias-loader.mjs", import.meta.url);

const { POST } = await import("../../app/api/chat/route.ts");
const { setHarnessReplay } = await import("./live.ts");
const { signSessionToken } = await import("../session-auth.ts");

const QUOTE = "1a20de84a50e3ce0";
const ROBERT = "robert@lnssigns.com";
const SELF = "daniel@boundariescoffee.com";
const ASK = "draft a reply to robert saying go ahead with the starbucks style drawing";
const THREAD = `From: Robert Hyman <${ROBERT}>
To: Daniel Keene <${SELF}>
Date: Mon, 24 Nov 2026 08:13:00 -0600
Subject: Quote For Monument Sign-Little Elm

Your cost for the monument sign installed with permit labor, permit fee, engineering is $21,695.00. With tax, final price is $23,484.84.
From: Daniel Keene <${SELF}>
To: Robert Hyman <${ROBERT}>
Date: Mon, 24 Nov 2026 16:40:00 -0600

Proceed.
From: Daniel Keene <${SELF}>
To: Robert Hyman <${ROBERT}>
Date: Tue, 25 Nov 2026 09:12:00 -0600

Site plan attached.`;

const MODELS = [
  "Hi Robert, Thanks for the update. Please go ahead with the Starbucks style drawing as discussed. The site plan. Best, Daniel.",
  "Everything to proceed. Please go ahead with the Starbucks style drawing as discussed. Best, Daniel.",
  "Let me know if you need any further information from my end. Please go ahead with the Starbucks style drawing as discussed. Thanks, Daniel.",
  "Everything to proceed. Best, Daniel.",
  "Let me know if you need any further information from my end. Thanks, Daniel.",
];

function recordedGather(body: string) {
  return {
    tools: {
      async search(source: string) {
        if (source !== "mail") return { ok: true, hits: [] };
        return {
          ok: true,
          hits: [
            {
              title: "Quote For Monument Sign-Little Elm",
              ref: `g0:${QUOTE}`,
              date: "2026-11-25",
              from: `Robert Hyman <${ROBERT}>`,
              replyTo: ROBERT,
              headers: `From: Robert Hyman <${ROBERT}>\nTo: Daniel Keene <${SELF}>`,
              accountEmail: SELF,
              snippet: "monument sign",
            },
            {
              title: "From Robert Hyman Regarding Monument Sign-Boundaries",
              ref: "g0:1a238aff00fbd5e8",
              date: "2026-12-02",
              from: `Robert Hyman <${ROBERT}>`,
              replyTo: "chessong@littleelm.gov",
              headers: `From: Robert Hyman <${ROBERT}>\nTo: Chris Chessong <chessong@littleelm.gov>`,
              accountEmail: SELF,
              snippet: "address numbers",
            },
          ],
        };
      },
      async read(_source: string, ref: string) {
        if (ref === `g0:${QUOTE}`) return { ok: true, title: "Quote For Monument Sign-Little Elm", text: THREAD, meta: { gmailThreadId: QUOTE, threadRef: `g0:${QUOTE}`, replyToEmail: ROBERT, accountEmail: SELF, subject: "Quote For Monument Sign-Little Elm" } };
        return { ok: true, title: "From Robert Hyman Regarding Monument Sign-Boundaries", text: "The drawing shows the address-number criteria.", meta: { gmailThreadId: "1a238aff00fbd5e8", replyToEmail: "chessong@littleelm.gov", accountEmail: SELF, subject: "From Robert Hyman Regarding Monument Sign-Boundaries" } };
      },
    },
    runNamed: async () => ({ ok: true, text: "" }),
    model: async () => ({
      text: "",
      toolCalls: [{ name: "email_draft", arguments: { to: ROBERT, subject: "Re: Quote For Monument Sign-Little Elm", thread_ref: QUOTE, body } }],
    }),
  };
}

function authed() {
  const token = signSessionToken({
    scope: "HATCH-SIGN-DRAFT",
    role: "Partner",
    label: "Daniel",
    departments: ["hq-ops"],
    enterprise: true,
    homeDepartment: "hq-ops",
  });
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

test("POST /api/chat names the thread topic for every live sign-draft model body", async () => {
  for (const body of MODELS) {
    setHarnessReplay(recordedGather(body));
    const res = await POST(new Request("https://hatch.example/api/chat", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({ query: ASK }),
    }));
    const json = await res.json() as { emailDraft?: { to?: string; body?: string; gmailThreadId?: string } };
    const draft = json.emailDraft?.body || "";
    assert.equal(json.emailDraft?.to, ROBERT, body);
    assert.equal(json.emailDraft?.gmailThreadId, QUOTE, body);
    assert.match(draft, /Starbucks style drawing/i, body);
    assert.doesNotMatch(draft, /as discussed|everything to proceed|further information|the site plan\./i, body);
    if (!/Starbucks style drawing/i.test(body)) assert.match(draft, /following up on the Starbucks style drawing for the monument sign/i, body);
  }
});
