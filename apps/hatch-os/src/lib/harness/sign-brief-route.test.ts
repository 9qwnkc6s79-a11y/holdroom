import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
process.env.HATCH_ROUTE_REPLAY = "1";
process.env.HATCH_DRAFT_DEBUG = "1";
process.env.HATCH_SESSION_SECRET = "test-session-secret-for-unit-tests";
process.env.HATCH_BETA_DIR = "/tmp/hatch-sign-brief-route";

register("./alias-loader.mjs", import.meta.url);

const { POST } = await import("../../app/api/chat/route.ts");
const { setHarnessReplay } = await import("./live.ts");
const { signSessionToken } = await import("../session-auth.ts");

const QUOTE_REF = "g0:1a20de84a50e3ce0";
const QUOTE = `From: Robert Hyman <robert@lnssigns.com>
To: Daniel Keene <daniel@boundariescoffee.com>
Date: Mon, 24 Nov 2026 08:13:00 -0600
Subject: Quote For Monument Sign-Little Elm

Your cost for the monument sign installed with permit labor, permit fee, engineering is $21,695.00. With tax, final price is $23,484.84. I'll see you tomorrow at 10:30 at Little Elm.

From: Daniel Keene <daniel@boundariescoffee.com>
To: Robert Hyman <robert@lnssigns.com>
Date: Mon, 24 Nov 2026 16:40:00 -0600

Proceed.

From: Daniel Keene <daniel@boundariescoffee.com>
To: Robert Hyman <robert@lnssigns.com>
Date: Tue, 25 Nov 2026 09:12:00 -0600

Site plan attached.`;

const JULY = `From: Alex Rivera <alex@example.com>
To: Daniel Keene <daniel@boundariescoffee.com>
Date: Wed, 22 Jul 2026 10:30:00 -0500
Subject: July Little Elm lunch

Lunch at Little Elm at 10:30 AM.`;

const CITY = `From: Robert Hyman <robert@lnssigns.com>
To: Chris Chessong <chessong@littleelm.gov>
Date: Wed, 2 Dec 2026 09:00:00 -0600
Subject: From Robert Hyman Regarding Monument Sign-Boundaries

The drawing shows the address-number criteria.`;

const CAL = "2026-11-25 10:30–11:30 (10:30 AM–11:30 AM) — Site visit with Robert Hyman at Little Elm";

const ASKS = [
  "whats the latest on the monument sign for little elm",
  "who is waiting on who with the sign again?",
  "and how much w tax",
  "did i send him the site plan?",
];

function recordedGather(includeCalendar: boolean) {
  return {
    tools: {
      async search(source: string) {
        if (source === "calendar") {
          return includeCalendar
            ? { ok: true, hits: [{ title: "Site visit with Robert Hyman", ref: "cal:site-visit", date: "2026-11-25", snippet: CAL, body: CAL }] }
            : { ok: true, hits: [] };
        }
        if (source !== "mail") return { ok: true, hits: [] };
        return {
          ok: true,
          hits: [
            { title: "Quote For Monument Sign-Little Elm", ref: QUOTE_REF, date: "2026-11-25", snippet: "final price is $23,484.84", body: QUOTE, from: "Robert Hyman <robert@lnssigns.com>", accountEmail: "daniel@boundariescoffee.com" },
            { title: "From Robert Hyman Regarding Monument Sign-Boundaries", ref: "g0:1a238aff00fbd5e8", date: "2026-12-02", snippet: "address-number criteria", body: CITY, from: "Robert Hyman <robert@lnssigns.com>" },
            { title: "July Little Elm lunch", ref: "g0:july22", date: "2026-07-22", snippet: "Lunch at Little Elm at 10:30 AM", body: JULY },
          ],
        };
      },
      async read(source: string, ref: string) {
        if (source === "mail" && ref === QUOTE_REF) return { ok: true, title: "Quote For Monument Sign-Little Elm", text: QUOTE };
        if (ref === "g0:1a238aff00fbd5e8") return { ok: true, title: "From Robert Hyman Regarding Monument Sign-Boundaries", text: CITY };
        if (ref === "g0:july22") return { ok: true, title: "July Little Elm lunch", text: JULY };
        return { ok: true, text: "" };
      },
    },
    runNamed: async () => ({ ok: true, text: "" }),
    model: async (request: { messages: { content: string }[] }) => {
      const blob = request.messages.map((message) => message.content).join("\n");
      if (/did i send him the site plan/i.test(blob)) {
        return { text: "They agreed to meet at Little Elm on Jul 22 at 10:30. They agreed to meet at Little Elm on November 24 at 10:30.", toolCalls: [] };
      }
      if (/how much w tax/i.test(blob)) {
        return { text: "Here is where the monument sign stands. The quote is $21,695.00. The quote is $21,695.00.", toolCalls: [] };
      }
      return { text: "Here is where the monument sign stands. The quote is $21,695.00.", toolCalls: [] };
    },
  };
}

function authed() {
  const token = signSessionToken({
    scope: "HATCH-SIGN-BRIEF",
    role: "Partner",
    label: "Daniel",
    departments: ["hq-ops"],
    enterprise: true,
    homeDepartment: "hq-ops",
  });
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function postTurn(query: string, threadId?: string) {
  const res = await POST(new Request("https://hatch.example/api/chat", {
    method: "POST",
    headers: authed(),
    body: JSON.stringify({ query, threadId }),
  }));
  const json = await res.json() as { text?: string; threadId?: string; briefDebug?: { quote: { filled: boolean; text: string; sourceSentence: string; ref: string }; visit: { filled: boolean; text: string; sourceSentence: string; ref: string }; yes: { filled: boolean; text: string; sourceSentence: string; ref: string }; plan: { filled: boolean; text: string; sourceSentence: string; ref: string } }; error?: string };
  return json;
}

test("POST /api/chat replays all four sign-brief turns against the recorded gather", async () => {
  setHarnessReplay(recordedGather(true));
  let threadId = "";
  const answers: string[] = [];
  for (const ask of ASKS) {
    const json = await postTurn(ask, threadId || undefined);
    assert.equal(json.error, undefined, ask);
    threadId = json.threadId || threadId;
    const text = json.text || "";
    answers.push(text);
    assert.match(text, /\$23,484\.84/, ask);
    assert.match(text, /Nov 25/, ask);
    assert.match(text, /10:30 AM/, ask);
    assert.match(text, /Little Elm/, ask);
    assert.match(text, /You said yes on Nov 24/, ask);
    assert.match(text, /You sent the site plan on Nov 25/, ask);
    assert.doesNotMatch(text, /\$21,695|jul|july|visited|november 24|permit application|awaiting|approval|\bmet\b/i, ask);
    assert.equal(json.briefDebug?.quote.filled, true, ask);
    assert.equal(json.briefDebug?.visit.filled, true, ask);
    assert.equal(json.briefDebug?.yes.filled, true, ask);
    assert.equal(json.briefDebug?.plan.filled, true, ask);
    assert.match(json.briefDebug?.quote.sourceSentence || "", /final price is \$23,484\.84/);
    assert.match(json.briefDebug?.quote.ref || "", /1a20de84a50e3ce0/);
    assert.match(json.briefDebug?.visit.sourceSentence || "", /site visit|see you tomorrow/i);
    assert.match(json.briefDebug?.yes.sourceSentence || "", /Proceed/);
    assert.match(json.briefDebug?.plan.sourceSentence || "", /Site plan attached/);
    assert.match(json.briefDebug?.plan.text || "", /Nov 25/);
  }
  assert.match(answers[1], /Nothing in the thread says anyone is waiting/);
  assert.equal((answers[2].match(/\$23,484\.84/g) || []).length, 1);
  assert.doesNotMatch(answers[2], /\$21,695/);
  assert.doesNotMatch(answers[3], /They agreed to meet/);
});

test("POST /api/chat still dates the visit Nov 25 when the calendar event was not gathered", async () => {
  setHarnessReplay(recordedGather(false));
  const json = await postTurn("whats the latest on the monument sign for little elm");
  assert.match(json.text || "", /Nov 25/);
  assert.match(json.text || "", /10:30 AM/);
  assert.match(json.text || "", /\$23,484\.84/);
  assert.doesNotMatch(json.text || "", /\$21,695|jul|july|november 24/i);
  assert.match(json.briefDebug?.visit.sourceSentence || "", /I'll see you tomorrow at 10:30 at Little Elm/);
  assert.match(json.briefDebug?.visit.ref || "", /1a20de84a50e3ce0/);
  assert.match(json.briefDebug?.quote.sourceSentence || "", /final price is \$23,484\.84/);
});
