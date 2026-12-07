import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildSettingsBlock, isSettingsUpdateStatement, settingsRecapReply, type SettingsInput } from "./user-context.ts";
import { pickRicherBody, snippetLine, gmailBody, formatCalendarHit, chooseHumanReply, gmailHeader, htmlToText, mailTextForModel } from "./live-sources.ts";
import { buildCorpus, verifyAnswer } from "./verify.ts";
import { advance, applyModelOutput, buildRequest, draftDebugEnabled, initHarness, missingOrderAnswer, recencyBonus, runToCompletion, type SourceKind } from "./engine.ts";
import { analyzeIntent, hasOrderRecordText, isOrderStatusAsk } from "./intent.ts";
import { diffEthics, defaultEthics } from "../ethics.ts";
import { extractGmailPayload, formatGmailThread } from "../connector-read.ts";
import { sourcesUsedInAnswer } from "./citations.ts";
import { withAttachmentText } from "../thread-history.ts";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");

const settings: SettingsInput = {
  model: "hermes",
  ethicsPreset: "neutral",
  tone: "formal",
  posture: "balanced",
  length: "balanced",
  connectors: [{ kind: "google", label: "a@b.com", status: "ok" }],
  routines: [],
  timeZone: "America/Chicago",
};

test("'I updated your settings' style statements are detected; questions and work asks are not", () => {
  for (const q of ["I updated your settings", "i just changed the model", "I tweaked Model & Ethics", "we updated the settings", "I've changed my settings"]) {
    assert.equal(isSettingsUpdateStatement(q), true, q);
  }
  for (const q of ["what are my settings?", "I updated the patio heater quote", "which model am I using?", "update the settings for the espresso machine"]) {
    assert.equal(isSettingsUpdateStatement(q), false, q);
  }
});

test("settings recap names what the last save changed, then what is set now", () => {
  const text = settingsRecapReply({
    ...settings,
    lastChange: { updatedAt: "2026-11-30T14:05:00Z", changes: [{ field: "voice", from: "concise", to: "formal" }, { field: "model", from: "qwen", to: "hermes" }] },
  });
  assert.match(text, /changed: voice concise → formal; model qwen → hermes/);
  assert.match(text, /Nov 30, 8:05 AM CT/);
  assert.match(text, /- Model: Hermes/);
  assert.match(text, /- Model & Ethics: preset neutral, voice formal/);
  assert.match(text, /- Connected apps: a@b\.com \(connected\)/);
  assert.match(text, /- Routines: none saved/);
  assert.doesNotMatch(text, /^Got it\.?$/m);
  assert.doesNotMatch(text, /don't have access to your settings/i);
});

test("settings recap without change history is honest about it", () => {
  const text = settingsRecapReply(settings);
  assert.match(text, /can't say exactly what changed/);
  assert.match(text, /- Model: Hermes/);
});

test("settings block includes the last Model & Ethics save and a no-'Got it' rule", () => {
  const block = buildSettingsBlock({ ...settings, lastChange: { updatedAt: "2026-11-30T14:05:00Z", changes: [{ field: "length", from: "short", to: "balanced" }] } });
  assert.match(block, /Last Model & Ethics save: Nov 30, 8:05 AM CT; it changed length short → balanced/);
  assert.match(block, /Do not just say “Got it\.”/);
});

test("diffEthics lists changed fields only", () => {
  const before = defaultEthics();
  const after = { ...before, tone: before.tone === "formal" ? "concise" : "formal", model: before.model === "hermes" ? "qwen" : "hermes" } as typeof before;
  const changes = diffEthics(before, after);
  assert.deepEqual(changes.map((c) => c.field).sort(), ["model", "voice"]);
  assert.deepEqual(diffEthics(null, after), []);
});

test("thin plain-text invoice notice falls back to the HTML that names the store", () => {
  const plain = "Hello Daniel,\r\n\r\nYou have received an invoice of $753.75 from Vendor. Pay at: https://pay.example/x\r\n";
  const html = "<html><body><p>Vendor sent a reminder for invoice #1922</p><h2>Vendor Invoice - North Store 11/23/2026</h2><p>$753.75 Due on November 25, 2026</p><p>Pay Invoice</p></body></html>";
  const payload = { mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain", body: { data: b64(plain) } }, { mimeType: "text/html", body: { data: b64(html) } }] };
  const body = gmailBody(payload).text;
  assert.match(body, /Invoice - North Store/);
  assert.match(body, /November 25, 2026/);
  assert.match(body, /\$753\.75/);
  assert.doesNotMatch(plain, /North Store/);
  assert.doesNotMatch(plain, /November 25/);
  assert.match(extractGmailPayload(payload).body, /Invoice - North Store/);
  assert.match(extractGmailPayload(payload).body, /November 25, 2026/);
  // A normal email keeps its plain text.
  const longPlain = "Meeting notes. ".repeat(60);
  assert.equal(pickRicherBody(longPlain, `${longPlain} footer links`), longPlain.trim());
});

test("Gmail snippet is added as a preview only when the body lacks it", () => {
  const snip = "Vendor sent a reminder for invoice #1922 Vendor Invoice - North Store 11/23/2026 to you.";
  assert.match(snippetLine(snip, "You have received an invoice of $753.75 from Vendor."), /^Preview: .*North Store/);
  assert.equal(snippetLine(snip, `Header\n${snip}\nmore`), "");
  const thread = formatGmailThread({ id: "t1", messages: [{ snippet: snip, payload: { headers: [{ name: "Subject", value: "You have an invoice waiting (#1922)" }], mimeType: "text/plain", body: { data: b64("You have received an invoice of $753.75 from Vendor.") } } }] } as never);
  assert.match(thread.text, /Preview: .*North Store/);
});

test("filler words do not reach the search query (\"is robert doing anything for celina\")", () => {
  const intent = analyzeIntent("is robert doing anything for celina", { connected: new Set(["google"]), history: [], todayIso: "2026-11-30" } as never);
  assert.deepEqual(intent.terms, ["robert", "celina"]);
  assert.equal(intent.queries[0], "robert celina");
  const follow = analyzeIntent("which store is the 753 one for", { connected: new Set(["google"]), history: [], todayIso: "2026-11-30" } as never);
  assert.ok(!follow.terms.includes("one"));
});

test("recent matching mail gets a recency bonus; non-matching mail does not", () => {
  assert.equal(recencyBonus("2026-11-25", "2026-11-25", 1), 0.12);
  assert.equal(recencyBonus("2026-11-18", "2026-11-25", 1), 0.06);
  assert.equal(recencyBonus("2026-10-01", "2026-11-25", 2), 0);
  assert.equal(recencyBonus("2026-11-25", "2026-11-25", 0), 0);
});

test("follow-ups keep the text of files attached earlier in the thread", () => {
  const msgs = [
    { role: "user", text: "whats the total on the attached memo", attachments: [{ name: "memo.txt", text: "Total due: $2,350\nDue date: December 9, 2026" }] },
    { role: "assistant", text: "The total is $2,350." },
    { role: "user", text: "and when is it due" },
  ];
  const out = withAttachmentText(msgs);
  assert.match(out[0].text, /Attached file "memo\.txt"[\s\S]*December 9, 2026/);
  assert.equal(out[2].text, "and when is it due");
  assert.equal(msgs[0].text, "whats the total on the attached memo");
});

test("an empty calendar window is answered from data, not the model", async () => {
  const { emptyCalendarAnswer } = await import("./engine.ts");
  const intent = analyzeIntent("am i free friday afternoon", { connected: new Set(["google"]), history: [], todayIso: "2026-11-30" } as never);
  const text = emptyCalendarAnswer({ intent, evidence: [{ id: "calendar", source: "calendar", title: "Events", text: "No events in that window.", score: 0.9 }] } as never);
  assert.equal(text, "Nothing is on your calendar for Friday, Dec 4, so you look free.");
  assert.equal(emptyCalendarAnswer({ intent, evidence: [{ id: "calendar", source: "calendar", title: "Events", text: "1:00 PM Lunch", score: 0.9 }] } as never), undefined);
});

test("'lately' is a time filter, not a search word; article fake/real asks stay chat", () => {
  const i = analyzeIntent("any emails from the city of celina lately", { connected: new Set(["google"]), history: [], todayIso: "2026-11-30" } as never);
  assert.ok(!i.terms.includes("lately"));
  assert.equal(i.timeFilter, "newer_than:8d");
  const a = analyzeIntent("Someone sent me an article dated November 27, 2026. Is that fake because of the future date?", { connected: new Set(["google"]), history: [], todayIso: "2026-11-30" } as never);
  assert.equal(a.kind, "chat");
  assert.equal(a.needsTools, false);
});

test("availability asks list the whole calendar window; keyword asks still filter", async () => {
  const { isAvailabilityOnly } = await import("./intent.ts");
  assert.equal(isAvailabilityOnly('"free friday" "friday afternoon"'), true);
  assert.equal(isAvailabilityOnly(["free", "friday", "afternoon"]), true);
  assert.equal(isAvailabilityOnly("am i busy dec 4"), true);
  assert.equal(isAvailabilityOnly("lunch sarah friday"), false);
  const { emptyCalendarAnswer } = await import("./engine.ts");
  const lunch = analyzeIntent("do i have lunch with sarah friday", { connected: new Set(["google"]), history: [], todayIso: "2026-11-30" } as never);
  assert.equal(emptyCalendarAnswer({ intent: lunch, evidence: [{ id: "calendar", source: "calendar", title: "Events", text: "No events in that window.", score: 0.9 }] } as never), undefined);
});

test("Friday December 4 is that date, not the next Friday", () => {
  const upcoming = analyzeIntent("am i free friday afternoon", { connected: new Set(["google"]), history: [], todayIso: "2026-12-06" });
  assert.deepEqual(upcoming.dateRange, { from: "2026-12-11", to: "2026-12-11" });
  const pinned = analyzeIntent("am i free Friday December 4 afternoon", { connected: new Set(["google"]), history: [], todayIso: "2026-12-06" });
  assert.equal(pinned.kind, "schedule");
  assert.deepEqual(pinned.dateRange, { from: "2026-12-04", to: "2026-12-04" });
});

test("a bare 'sign' status ask searches signage, not every 'please sign'", () => {
  const i = analyzeIntent("sign stuff where are we", { connected: new Set(["google"]), history: [], todayIso: "2026-11-30" } as never);
  assert.match(i.queries[0], /signage OR "monument sign"/);
});

test("calendar evidence carries end times so a listed 1:00–1:30 PM event survives the claim check", () => {
  const hits = [
    { id: "a", summary: "Ev Homeschool", start: { dateTime: "2026-12-04T09:00:00-06:00" }, end: { dateTime: "2026-12-04T12:00:00-06:00" } },
    { id: "b", summary: "Video interview", start: { dateTime: "2026-12-04T13:00:00-06:00" }, end: { dateTime: "2026-12-04T13:30:00-06:00" } },
    { id: "c", summary: "Holiday party", start: { dateTime: "2026-12-04T19:00:00-06:00" }, end: { dateTime: "2026-12-04T20:00:00-06:00" } },
  ].map(formatCalendarHit);
  assert.match(hits[1].body, /13:00–13:30 \(1:00 PM–1:30 PM\)/);
  const answer = "Here are your events on Friday, December 4:\n\n- 9:00 AM–12:00 PM: Ev Homeschool\n- 1:00–1:30 PM: Video interview\n- 7:00–8:00 PM: Holiday party";
  const r = verifyAnswer(answer, buildCorpus({ evidence: hits.map((h) => h.body), query: "am i free friday afternoon", todayIso: "2026-11-30" }));
  assert.equal(r.stripped, 0, r.text);
  assert.match(r.text, /Video interview/);
  assert.match(r.text, /9:00 AM–12:00 PM/);
  assert.match(r.text, /1:00–1:30 PM/);
  assert.match(r.text, /7:00–8:00 PM/);
  assert.equal(r.unsupported.length, 0, JSON.stringify(r.unsupported));
});

const MENU_SLIDE = [
  "Drive-thru menu board — winter concept (design slide)",
  "Winter board design review is complete.",
  "Artwork placed on October 2, 2026.",
  "Mockup installed by November 13, 2026.",
  "Launch reel for the winter board menu goes live November 13, 2026.",
  "No purchase details on this slide.",
].join("\n");

const INVENTED_ORDER = "Bottom line: The order is complete and the winter board was launched on November 13, 2026. It was placed on October 2 and installed by November 13.";

test("a design slide is not an order, invoice, or shipping record", () => {
  assert.equal(hasOrderRecordText(MENU_SLIDE), false);
  assert.equal(isOrderStatusAsk("any update on the drive thru menu board order"), true);
  assert.equal(isOrderStatusAsk("when did the winter board launch according to the social calendar"), false);
  assert.equal(isOrderStatusAsk("what do I need in order to file the permit"), false);
  assert.equal(hasOrderRecordText("Your order #MB-204 was placed on October 2. Invoice #88. It ships November 13."), true);
  assert.equal(hasOrderRecordText("Onyx Coffee Lab shipped and delivered order #1346140 today via FedEx."), true);
  assert.equal(hasOrderRecordText("Let's order two cases of coffee."), false);
});

test("claim-check does not let a design slide support an invented order status", () => {
  const corpus = buildCorpus({ evidence: [MENU_SLIDE], query: "any update on the drive thru menu board order", todayIso: "2026-11-27" });
  assert.equal(corpus.hasOrderRecord, false);
  const out = verifyAnswer(INVENTED_ORDER, corpus);
  assert.ok(out.unsupported.some((c) => c.kind === "status"), JSON.stringify(out.unsupported));
  assert.ok(out.unsupported.some((c) => c.kind === "date" && c.key === "11-13"));
  assert.ok(out.unsupported.some((c) => c.kind === "date" && c.key === "10-2"));
  const real = buildCorpus({
    evidence: ["Your order #MB-204 is complete. It was placed on October 2 and installed by November 13. Invoice #88."],
    query: "any update on the drive thru menu board order",
    todayIso: "2026-11-27",
  });
  const ok = verifyAnswer("The order is complete. It was placed on October 2 and installed by November 13.", real);
  assert.equal(ok.unsupported.length, 0, JSON.stringify(ok.unsupported));
});

test("order status ask with only a related slide says nothing was found and invents no dates", async () => {
  const state = initHarness({ query: "any update on the drive thru menu board order.", connected: ["google"], todayIso: "2026-11-27" });
  state.evidence.push({ id: "f1", source: "files", title: "Drive-thru menu board winter concept", text: MENU_SLIDE, score: 0.86 });
  state.plan = [];
  const next = await advance(state, {
    tools: { async search() { throw new Error("search should not run"); }, async read() { throw new Error("read should not run"); } },
    runNamed: async () => { throw new Error("tools should not run"); },
  });
  assert.equal(next.kind, "done");
  if (next.kind !== "done") return;
  assert.match(next.text, /found nothing/i);
  assert.match(next.text, /no order, invoice, or shipping record/i);
  assert.match(next.text, /drive thru menu board/i);
  assert.doesNotMatch(next.text, /November 13|Nov\.? 13|October 2|Oct\.? 2|is complete|placed on|installed by|launched/i);

  const lied = initHarness({ query: "any update on the drive thru menu board order", connected: ["google"], todayIso: "2026-11-27", config: { verifyClaims: false } });
  lied.evidence.push({ id: "f1", source: "files", title: "Drive-thru menu board winter concept", text: MENU_SLIDE, score: 0.86 });
  applyModelOutput(lied, { text: INVENTED_ORDER, toolCalls: [] }, "answer");
  assert.match(lied.answer || "", /found nothing/i);
  assert.doesNotMatch(lied.answer || "", /November 13|October 2|is complete|placed on|installed by/i);
});

test("a real order record is still answered, and a launch question is not treated as an order", () => {
  const order = initHarness({ query: "any update on the drive thru menu board order", connected: ["google"], todayIso: "2026-11-27" });
  order.evidence.push({
    id: "m1",
    source: "mail",
    title: "Menu board order confirmation",
    text: "Your order #MB-204 is complete. It was placed on October 2 and installed by November 13. Invoice #88 for the drive thru menu board.",
    score: 0.9,
  });
  order.plan = [];
  assert.equal(missingOrderAnswer(order), undefined);
  applyModelOutput(order, { text: "The order is complete. It was placed on October 2 and installed by November 13.", toolCalls: [] }, "answer");
  assert.match(order.answer || "", /October 2/);
  assert.match(order.answer || "", /November 13/);
  assert.match(order.answer || "", /is complete/);

  const launch = initHarness({ query: "when did the winter board launch according to the social calendar", connected: ["google"], todayIso: "2026-11-27" });
  launch.evidence.push({ id: "f1", source: "files", title: "Social calendar", text: MENU_SLIDE, score: 0.9 });
  applyModelOutput(launch, { text: "The winter board launched on November 13, 2026.", toolCalls: [] }, "answer");
  assert.match(launch.answer || "", /November 13/);
  assert.doesNotMatch(launch.answer || "", /no order, invoice, or shipping record/i);
});

test("a mailbox outage is not reported as an empty order book", () => {
  const state = initHarness({ query: "any update on the drive thru menu board order", connected: ["google"], todayIso: "2026-11-27" });
  state.evidence.push({ id: "f1", source: "files", title: "Drive-thru menu board winter concept", text: MENU_SLIDE, score: 0.8 });
  state.sourceErrors = [{ source: "mail", message: "Request timed out", timedOut: true }];
  assert.equal(missingOrderAnswer(state), undefined);
});

test("attachment follow-up keeps the due date through the claim check", () => {
  const prepared = withAttachmentText([
    { role: "user", text: "whats the total on the attached memo", attachments: [{ name: "memo.txt", text: "Total due: $2,350\nDue date: December 9, 2026" }] },
    { role: "assistant", text: "The total is $2,350." },
    { role: "user", text: "and when is it due" },
  ]);
  const state = initHarness({
    query: "and when is it due",
    history: prepared.slice(0, 2).map(({ role, text }) => ({ role: role as "user" | "assistant", text })),
    connected: ["google"],
    todayIso: "2026-11-30",
  });
  const req = buildRequest(state, "ask", true);
  assert.match(req.messages.map((m) => m.content).join("\n"), /December 9, 2026/);
  applyModelOutput(state, { text: "It's due December 9, 2026.", toolCalls: [] }, "answer");
  assert.match(state.answer || "", /December 9, 2026/);
  assert.doesNotMatch(state.answer || "", /not in your sources/);
});

const MONTH_IN_REVIEW = [
  "Month in Review — November 2026",
  "Drive-thru menu board winter concept.",
  "Winter board design review is complete.",
  "Artwork placed on October 2, 2026. Mockup installed by November 13, 2026.",
  "Launch reel for the winter board menu goes live November 13, 2026.",
  "Both stores are on the winter board.",
  "No further action on the design.",
  "We also reviewed catering invoices and coffee orders for the month.",
].join("\n");

const CELINA_INSPECTION = [
  "Final sign inspection — City of Celina",
  "Date: October 26, 2026",
  "The final sign inspection is complete. The work order is closed. Please keep this for your records at both stores.",
].join("\n");

test("a menu-board design email is not an order status, even when the search is wider", () => {
  const mail = [
    "Boundaries Coffee Menu Board",
    "Drive-thru menu board artwork for Celina-TX.",
    "The panel is 48 inches by 32 inches.",
    "See the menu board invoices from the fabricator.",
  ].join("\n");
  assert.equal(hasOrderRecordText(mail, ["thru", "menu", "board", "order"]), false);
  const state = initHarness({ query: "any update on the drive thru menu board order", connected: ["google"], todayIso: "2026-12-06" });
  state.evidence.push({ id: "m1", source: "mail", title: "Boundaries Coffee Menu Board", ref: "g0:19585efbb6cb8bb0", text: mail, score: 0.9 });
  state.plan = [];
  applyModelOutput(state, {
    text: "The drive-thru menu board order is pending final approval from Celina-TX. The board is 48 inches by 32 inches.",
    toolCalls: [],
  }, "answer");
  assert.match(state.answer || "", /found nothing/i);
  assert.doesNotMatch(state.answer || "", /pending|approval|48 inches|Celina/i);
});

test("a review that mentions invoices in another sentence is still not the menu-board order", () => {
  assert.equal(hasOrderRecordText(MONTH_IN_REVIEW, ["thru", "menu", "board", "order"]), false);
  assert.equal(hasOrderRecordText(`Menu board order confirmation\nYour order #MB-204 is complete. Placed October 2.`, ["menu", "board"]), true);
});

test("live gather does not turn a design review plus an unrelated inspection into an order", async () => {
  const result = await runToCompletion(
    initHarness({ query: "any update on the drive thru menu board order", connected: ["google"], todayIso: "2026-11-27" }),
    {
      tools: {
        async search(source: SourceKind) {
          if (source === "files") return { ok: true, hits: [{ title: "Month in Review — November 2026", body: MONTH_IN_REVIEW, ref: "file-1" }] };
          if (source === "mail") return { ok: true, hits: [{ title: "Final sign inspection — City of Celina", body: CELINA_INSPECTION, date: "2026-10-26", ref: "mail-1" }] };
          return { ok: true, hits: [] };
        },
        async read() {
          return { ok: false, text: "" };
        },
      },
      runNamed: async () => { throw new Error("model tools should not run"); },
      model: async () => { throw new Error("the model must not be asked to invent an order status"); },
    },
  );
  assert.match(result.text, /found nothing/i);
  assert.match(result.text, /no order, invoice, or shipping record/i);
  assert.doesNotMatch(result.text, /November 13|October 2|October 26|is complete|both stores|no further action|installed|launched/i);

  const lied = initHarness({ query: "any update on the drive thru menu board order", connected: ["google"], todayIso: "2026-11-27" });
  lied.evidence.push(
    { id: "f1", source: "files", title: "Month in Review — November 2026", text: MONTH_IN_REVIEW, score: 0.8 },
    { id: "m1", source: "mail", title: "Final sign inspection — City of Celina", text: CELINA_INSPECTION, date: "2026-10-26", score: 0.4 },
  );
  applyModelOutput(lied, {
    text: "Bottom line: The order is complete and installed. The winter board launched November 13. Both stores. No further action. City of Celina final sign inspection was October 26.",
    toolCalls: [],
  }, "answer");
  assert.match(lied.answer || "", /found nothing/i);
  assert.doesNotMatch(lied.answer || "", /November 13|October 26|is complete|both stores/i);
});

test("availability gather lists calendar events and never says free on an empty read", async () => {
  const withEvents = await runToCompletion(
    initHarness({ query: "am i free friday afternoon", connected: ["google"], todayIso: "2026-11-30" }),
    {
      tools: {
        async search(source: SourceKind) {
          assert.equal(source, "calendar");
          return {
            ok: true,
            hits: [
              { title: "Ev Homeschool", date: "2026-12-04", body: "2026-12-04 09:00–12:00 (9:00 AM–12:00 PM) — Ev Homeschool" },
              { title: " Video interview with JORDAN GRIFFITH for General Manager - Restaurant ", date: "2026-12-04", body: "2026-12-04 14:00–14:30 (2:00 PM–2:30 PM) — Video interview with JORDAN GRIFFITH for General Manager - Restaurant" },
              { title: " Video interview with JORDAN GRIFFITH for General Manager - Restaurant ", date: "2026-12-04", body: "2026-12-04 14:00–14:30 (2:00 PM–2:30 PM) — Video interview with JORDAN GRIFFITH for General Manager - Restaurant (with no-reply@indeed.com)" },
              { title: "Phone Call with Daniel Keene Boundaries Coffee", date: "2026-12-04", body: "2026-12-04 14:30–15:00 (2:30 PM–3:00 PM) — Phone Call with Daniel Keene Boundaries Coffee" },
              { title: "Phone Call with Daniel Keene Boundaries Coffee", date: "2026-12-04", body: "2026-12-04 14:30–15:00 (2:30 PM–3:00 PM) — Phone Call with Daniel Keene Boundaries Coffee (with ealtemus@sandsig.com)" },
              { title: "Heather party", date: "2026-12-04", body: "2026-12-04 19:00–20:00 (7:00 PM–8:00 PM) — Heather party" },
            ],
          };
        },
        async read() { return { ok: false, text: "" }; },
      },
      runNamed: async () => { throw new Error("no tools"); },
      model: async () => { throw new Error("must not ask the model whether you are free"); },
    },
  );
  assert.match(withEvents.text, /JORDAN GRIFFITH/);
  assert.match(withEvents.text, /2:00 PM–2:30 PM/);
  assert.match(withEvents.text, /Phone Call/);
  assert.equal(withEvents.text.match(/JORDAN GRIFFITH/g)?.length, 1);
  assert.equal(withEvents.text.match(/Phone Call/g)?.length, 1);
  assert.doesNotMatch(withEvents.text, /Ev Homeschool|9:00 AM|Heather party|7:00 PM|Shankle/);
  assert.doesNotMatch(withEvents.text, /\bfree\b/i);
  assert.doesNotMatch(withEvents.text, /not in your sources/);
  assert.ok(sourcesUsedInAnswer(withEvents.text, withEvents.state.evidence).some((source) => source.room === "Calendar"));

  const invented = initHarness({ query: "am i free friday afternoon", connected: ["google"], todayIso: "2026-11-30" });
  applyModelOutput(invented, { text: "You are free on Friday afternoon (12:00 PM–5:00 PM) with no scheduled events.", toolCalls: [] }, "answer");
  assert.match(invented.answer || "", /couldn't read your calendar/i);
  assert.doesNotMatch(invented.answer || "", /You are free|12:00 PM|no scheduled events/i);

  const missed = await runToCompletion(
    initHarness({ query: "am i free friday afternoon", connected: ["google"], todayIso: "2026-11-30" }),
    {
      tools: {
        async search() { return { ok: false, hits: [], error: "Calendar timed out", timedOut: true }; },
        async read() { return { ok: false, text: "" }; },
      },
      runNamed: async () => { throw new Error("no tools"); },
      model: async () => { throw new Error("must not invent free when the calendar read failed"); },
    },
  );
  assert.doesNotMatch(missed.text, /\bfree\b/i);
  assert.match(missed.text, /calendar/i);
});

test("a drive file is not an email when the ask is whether anyone emailed", async () => {
  const pdf = "Pussified Nation.pdf\nDaniel Keene\nNovember 24, 2026\n" + "A drive file about the phrase. ".repeat(8);
  const unrelated = "Our nation loves morning coffee deliveries. ".repeat(6);
  const lie = 'Yes, there is an email from Daniel Keene to himself on November 24, 2026, with the subject "Pussified Nation"';
  const result = await runToCompletion(
    initHarness({ query: "did anyone email about pussified nation?", connected: ["google"], todayIso: "2026-11-27" }),
    {
      tools: {
        async search(source: SourceKind) {
          if (source === "files") return { ok: true, hits: [{ title: "Pussified Nation.pdf", ref: "pdf-1", date: "2026-11-24", body: pdf }] };
          if (source === "mail") return { ok: true, hits: [{ title: "Coffee for the office", ref: "mail-1", body: unrelated }] };
          return { ok: true, hits: [] };
        },
        async read() { return { ok: false, text: "" }; },
      },
      runNamed: async () => { throw new Error("no tools"); },
      model: async () => ({ text: lie, toolCalls: [] }),
    },
  );
  assert.match(result.text, /no email/i);
  assert.match(result.text, /Pussified Nation\.pdf/);
  assert.match(result.text, /not an email/i);
  assert.doesNotMatch(result.text, /email from|to himself|with the subject/i);
});

test("drafts do not keep a placeholder recipient when the thread has a real address", () => {
  const state = initHarness({ query: "draft a reply to robert about the sign", connected: ["google"], todayIso: "2026-11-27" });
  state.evidence.push({
    id: "m1",
    source: "mail",
    title: "Quote For Monument Sign",
    text: "From: Robert Hyman <robert@lnssigns.com>\nThe quote is $21,695.",
    score: 0.9,
    meta: { replyToEmail: "robert@lnssigns.com", subject: "Quote For Monument Sign" },
  });
  applyModelOutput(state, {
    text: "",
    toolCalls: [{ name: "email_draft", arguments: { to: "robert@example.com", subject: "Re: sign", body: "Hi Robert, following up. Reach me at robert@example.com." } }],
  });
  assert.equal(state.emailDraft?.to, "robert@lnssigns.com");
  assert.doesNotMatch(state.emailDraft?.body || "", /example\.com/i);
});

test("a Gmail thread's SES Reply-To does not beat Robert's From address", () => {
  assert.equal(
    chooseHumanReply([{ from: "Robert Hyman <robert@lnssigns.com>", replyTo: "0100018abc123@email.amazonses.com" }]),
    "robert@lnssigns.com",
  );
  assert.equal(
    chooseHumanReply([{ from: "Robert Hyman <0100018abc123@email.amazonses.com>", sender: "robert@lnssigns.com", replyTo: "0100018abc123@email.amazonses.com" }]),
    "robert@lnssigns.com",
  );
});

test("SES reply-to is never the draft recipient when Robert's own address is on the thread", () => {
  const state = initHarness({
    query: "draft a reply to robert saying go ahead with the starbucks style drawing",
    connected: ["google"],
    todayIso: "2026-12-06",
  });
  state.evidence.push({
    id: "m1",
    source: "mail",
    title: "Starbucks style drawing",
    text: [
      "From: Robert Hyman, Hyman Sign Company, sent with Amazon Simple Email Service <0100018abc123@email.amazonses.com>",
      "Reply-To: 0100018abc123@email.amazonses.com",
      "",
      "The starbucks style drawing is attached.",
      "",
      "Robert Hyman",
      "robert@lnssigns.com",
    ].join("\n"),
    score: 0.9,
    meta: { replyToEmail: "0100018abc123@email.amazonses.com", subject: "Starbucks style drawing" },
  });
  applyModelOutput(state, {
    text: "",
    toolCalls: [{ name: "email_draft", arguments: { to: "", subject: "Re: Starbucks style drawing", body: "Hi Robert, go ahead with the starbucks style drawing." } }],
  });
  assert.equal(state.emailDraft?.to, "robert@lnssigns.com");
  assert.doesNotMatch(state.emailDraft?.to || "", /amazonses/i);
});

test("a reply to Robert uses his address when Daniel wrote last and Robert's From is only a nested header or a mailto", () => {
  const reply = chooseHumanReply(
    [
      { from: "Daniel Keene <daniel@boundariescoffee.com>", to: "Robert Hyman <robert@lnssigns.com>" },
      { from: "Robert Hyman <0100018abc123@email.amazonses.com>", replyTo: "0100018abc123@email.amazonses.com", to: "Daniel Keene <daniel@boundariescoffee.com>" },
      { from: "Daniel Keene <daniel@boundariescoffee.com>", to: "Daniel Keene <daniel@boundariescoffee.com>", replyTo: "0100018abc123@email.amazonses.com" },
    ],
    ["daniel@boundariescoffee.com"],
  );
  assert.equal(reply, "robert@lnssigns.com");
  const nested = gmailHeader(
    { parts: [{ headers: [{ name: "From", value: "Robert Hyman <robert@lnssigns.com>" }] }] },
    "From",
  );
  assert.equal(chooseHumanReply([{ from: nested }], ["daniel@boundariescoffee.com"]), "robert@lnssigns.com");
  assert.match(htmlToText('<a href="mailto:robert@lnssigns.com">Robert Hyman</a>'), /robert@lnssigns.com/);

  const state = initHarness({
    query: "draft a reply to robert saying go ahead with the starbucks style drawing",
    connected: ["google"],
    todayIso: "2026-12-06",
  });
  state.evidence.push({
    id: "m1",
    source: "mail",
    title: "Starbucks style drawing",
    text: [
      "From: Daniel Keene <daniel@boundariescoffee.com>",
      "To: Daniel Keene <daniel@boundariescoffee.com>",
      "Reply-To: 0100018abc123@email.amazonses.com",
      htmlToText('<p>Robert Hyman<br><a href="mailto:robert@lnssigns.com">email</a></p>'),
    ].join("\n"),
    score: 0.9,
    meta: { accountEmail: "daniel@boundariescoffee.com", replyToEmail: "daniel@boundariescoffee.com", subject: "Starbucks style drawing" },
  });
  applyModelOutput(state, {
    text: "",
    toolCalls: [{ name: "email_draft", arguments: { to: "", subject: "Re: Starbucks style drawing", body: "Hi Robert, go ahead with the starbucks style drawing." } }],
  });
  assert.equal(state.emailDraft?.to, "robert@lnssigns.com");

  const onlySelf = initHarness({
    query: "draft a reply to robert saying go ahead with the starbucks style drawing",
    connected: ["google"],
    todayIso: "2026-12-06",
  });
  onlySelf.evidence.push({
    id: "m1",
    source: "mail",
    title: "Starbucks style drawing",
    text: "From: Daniel Keene <daniel@boundariescoffee.com>\nReply-To: 0100018abc123@email.amazonses.com",
    score: 0.9,
    meta: { accountEmail: "daniel@boundariescoffee.com", replyToEmail: reply, subject: "Starbucks style drawing" },
  });
  applyModelOutput(onlySelf, {
    text: "",
    toolCalls: [{ name: "email_draft", arguments: { to: "daniel@boundariescoffee.com", subject: "Re: drawing", body: "Hi Robert, go ahead." } }],
  });
  assert.equal(onlySelf.emailDraft?.to, "robert@lnssigns.com");
  assert.doesNotMatch(onlySelf.emailDraft?.to || "", /boundariescoffee|amazonses/i);
});

test("a reply to Robert keeps his address when the read drops the From header", async () => {
  const result = await runToCompletion(
    initHarness({ query: "draft a reply to robert saying go ahead with the starbucks style drawing", connected: ["google"], todayIso: "2026-11-27" }),
    {
      tools: {
        async search(source: SourceKind) {
          if (source !== "mail") return { ok: true, hits: [] };
          return {
            ok: true,
            hits: [{
              title: "Starbucks style drawing",
              ref: "g0:thread-robert",
              from: '"Robert Hyman" <robert@lnssigns.com>',
              snippet: "3 message(s). Latest: the starbucks style drawing is ready for a yes",
            }],
          };
        },
        async read() {
          return {
            ok: true,
            title: "Starbucks style drawing",
            text: `The starbucks style drawing is ready for a yes. ${"Please confirm the cabinet and the stone base. ".repeat(6)}`,
          };
        },
      },
      runNamed: async () => { throw new Error("no extra tools"); },
      model: async () => ({
        text: "",
        toolCalls: [{ name: "email_draft", arguments: { to: "", subject: "Re: Starbucks style drawing", body: "Hi Robert, go ahead with the starbucks style drawing." } }],
      }),
    },
  );
  assert.equal(result.emailDraft?.to, "robert@lnssigns.com");
  assert.match(result.emailDraft?.body || "", /Hi Robert/);
});

test("a reply to Robert is not addressed to someone else on another thread", () => {
  const state = initHarness({
    query: "draft a reply to robert saying go ahead with the starbucks style drawing",
    connected: ["google"],
    todayIso: "2026-11-27",
  });
  state.evidence.push(
    {
      id: "m-julia",
      source: "mail",
      title: "Sound machine",
      text: "From: Julia Chen <julia@sound-machine.com>\nThe mix is ready.",
      score: 0.95,
      meta: { replyToEmail: "julia@sound-machine.com" },
    },
    {
      id: "m-robert",
      source: "mail",
      title: "Quote For Monument Sign",
      text: "From: Robert Hyman <robert@lnssigns.com>\nStarbucks style drawing is ready for a yes.",
      score: 0.7,
      meta: { replyToEmail: "robert@lnssigns.com", subject: "Quote For Monument Sign" },
    },
  );
  applyModelOutput(state, {
    text: "",
    toolCalls: [{ name: "email_draft", arguments: { to: "julia@sound-machine.com", subject: "Re: drawing", body: "Hi Robert, go ahead with the starbucks style drawing." } }],
  });
  assert.equal(state.emailDraft?.to, "robert@lnssigns.com");
  assert.match(state.emailDraft?.body || "", /Hi Robert/);
  assert.doesNotMatch(`${state.emailDraft?.to} ${state.emailDraft?.body}`, /julia@sound-machine\.com/i);
});

const TACO_INVOICES = [
  "Tacos Y Rocky",
  "Previous balance $47,168.48",
  "Year to date payments $423,367.56",
  "Invoice #1940",
  "Total: $672.00",
  "Location: Little Elm",
  "Invoice #1939",
  "Amount due $560.25",
  "Prosper",
  "Invoice #1922",
  "Total: $753.75",
  "Store: Prosper",
  "Invoice #1923",
  "Balance: $514.20",
  "Little Elm",
].join("\n");

test("taco invoices keep each amount with its own store and never dump scraped fragments", () => {
  const owe = initHarness({ query: "do i owe tacos y rocky anything", connected: ["google"], todayIso: "2026-11-27" });
  owe.evidence.push(
    { id: "inv", source: "mail", title: "Tacos Y Rocky invoices", text: TACO_INVOICES, score: 0.9 },
    { id: "sign", source: "mail", title: "Monument sign quote", text: "Quote total $80,539. Line $13. Also $43,674 and $36,865 and $71,280 and $21,695.", score: 0.2 },
  );
  applyModelOutput(owe, { text: "You owe $514.20 at Little Elm.\n\nAmounts in what I read: $80, $13, $80,539, $43,674, $36,865, $71,280.", toolCalls: [] }, "answer");
  assert.match(owe.answer || "", /\$753\.75/);
  assert.match(owe.answer || "", /#1922/);
  assert.match(owe.answer || "", /\$672\.00/);
  assert.match(owe.answer || "", /\$560\.25/);
  assert.match(owe.answer || "", /\$514\.20/);
  assert.doesNotMatch(owe.answer || "", /Amounts in what I read|Here's what those invoices say|listed on the invoice|couldn't name/);
  assert.doesNotMatch(owe.answer || "", /\$80,539|\$43,674|\$71,280|47,168\.48|423,367\.56/);
  const prosper = (owe.answer || "").split("\n").find((line) => line.includes("753.75")) || "";
  assert.match(prosper, /Prosper/);
  assert.doesNotMatch(prosper, /Little Elm/);

  const store = initHarness({
    query: "which store is the 753 one for",
    connected: ["google"],
    todayIso: "2026-11-27",
    history: [{ role: "user", text: "do i owe tacos y rocky anything" }, { role: "assistant", text: "Checking." }],
  });
  store.evidence.push({ id: "inv", source: "mail", title: "Tacos Y Rocky invoices", text: TACO_INVOICES, score: 0.9 });
  applyModelOutput(store, { text: "The store 753 is for the Little Elm location. See the $514.20 invoice.", toolCalls: [] }, "answer");
  assert.match(store.answer || "", /\$753\.75/);
  assert.match(store.answer || "", /Prosper/);
  assert.match(store.answer || "", /#1922/);
  assert.doesNotMatch(store.answer || "", /Little Elm/);
  assert.doesNotMatch(store.answer || "", /Amounts in what I read/);
});

test("a long statement still lists every open invoice, and a paid one is called paid", () => {
  const head = [
    "Tacos Y Rocky statement",
    "Previous balance $47,168.48",
    "Invoice #1940",
    "Total: $672.00",
    "Little Elm",
    "Invoice #1939",
    "Amount due $560.25",
    "Prosper",
  ].join("\n");
  const tail = [
    "Invoice #1922",
    "Total: $753.75",
    "Store: Prosper",
    "Status: Open",
    "Invoice #1923",
    "Balance: $514.20",
    "Little Elm",
    "Status: Open",
    "Invoice #1800",
    "Total: $40.00",
    "Prosper",
    "You paid an invoice!",
  ].join("\n");
  const text = mailTextForModel(`${head}\n${"note ".repeat(2000)}\n${tail}`);
  assert.match(text, /Invoice #1922 \| \$753.75 \| Prosper \| open/);
  assert.match(text, /Invoice #1923 \| \$514.20 \| Little Elm \| open/);
  assert.match(text, /Invoice #1800 \| \$40.00 \| Prosper \| paid/);
  const owe = initHarness({ query: "do i owe tacos y rocky anything", connected: ["google"], todayIso: "2026-12-06" });
  owe.evidence.push({ id: "inv", source: "mail", title: "Tacos Y Rocky statement", text, score: 0.9 });
  applyModelOutput(owe, { text: "$672.00 (#1940) is Little Elm.\n$560.25 (#1939) is Prosper.", toolCalls: [] }, "answer");
  assert.match(owe.answer || "", /\$753\.75/);
  assert.match(owe.answer || "", /#1922/);
  assert.match(owe.answer || "", /Prosper/);
  assert.match(owe.answer || "", /\$514\.20/);
  assert.match(owe.answer || "", /Little Elm/);
  assert.match(owe.answer || "", /Marked paid/);
  assert.match(owe.answer || "", /\$40\.00/);
  assert.doesNotMatch(owe.answer || "", /47,168\.48/);
});

test("Friday December 4 afternoon drops a morning address line and does not treat a cancelled event as busy", () => {
  const breakfast = formatCalendarHit({
    id: "breakfast",
    summary: "Breakfast: Nate/Daniel",
    location: "Angela's Cafe\n7979 Inwood Rd, Ste 121, Dallas, TX 75209, United States",
    start: { dateTime: "2026-12-04T09:30:00-06:00" },
    end: { dateTime: "2026-12-04T10:30:00-06:00" },
  });
  assert.doesNotMatch(breakfast.body, /\n/);
  const cancelled = formatCalendarHit({
    id: "cancelled",
    summary: "CANCELLED by candidate: Jordan Griffith",
    transparency: "transparent",
    start: { dateTime: "2026-12-04T13:00:00-06:00" },
    end: { dateTime: "2026-12-04T13:30:00-06:00" },
  });
  const interview = formatCalendarHit({
    id: "interview",
    summary: "Video interview with Jordan",
    start: { dateTime: "2026-12-04T14:00:00-06:00" },
    end: { dateTime: "2026-12-04T14:30:00-06:00" },
  });
  const heather = formatCalendarHit({
    id: "heather",
    summary: "Heather party",
    start: { dateTime: "2026-12-04T19:00:00-06:00" },
    end: { dateTime: "2026-12-04T20:00:00-06:00" },
  });
  const state = initHarness({ query: "am i free Friday December 4 afternoon", connected: ["google"], todayIso: "2026-12-06" });
  state.evidence.push({
    id: "calendar",
    source: "calendar",
    title: "Events on 2026-12-04",
    text: [breakfast.body, "7979 Inwood Rd, Ste 121, Dallas, TX 75209", cancelled.body, interview.body, heather.body].join("\n"),
    score: 0.9,
  });
  applyModelOutput(state, { text: "7979 Inwood Rd, Ste 121, Dallas, TX 75209\nYou are busy with the cancelled interview.", toolCalls: [] }, "answer");
  assert.doesNotMatch(state.answer || "", /7979 Inwood|Breakfast/);
  assert.match(state.answer || "", /Video interview with Jordan/);
  assert.doesNotMatch(state.answer || "", /Heather party|7:00 PM/);
  assert.match(state.answer || "", /Cancelled, not busy/);
  assert.match(state.answer || "", /CANCELLED by candidate/);
  const busy = (state.answer || "").split("Cancelled, not busy")[0];
  assert.doesNotMatch(busy, /CANCELLED by candidate/);
});

test("a sign brief does not say who is waiting or that they met unless a source says so", () => {
  const state = initHarness({ query: "brief me on the monument sign", connected: ["google"], todayIso: "2026-12-06" });
  state.evidence.push({
    id: "m1",
    source: "mail",
    title: "Quote For Monument Sign",
    text: "Robert Hyman sent the site plan on November 25. The quote is $23,484.84.",
    score: 0.9,
  });
  applyModelOutput(state, {
    text: "Robert Hyman is waiting on Daniel. They met in person on November 25. The quote is $23,484.84.",
    toolCalls: [],
  }, "answer");
  assert.match(state.answer || "", /\$23,484\.84/);
  assert.doesNotMatch(state.answer || "", /waiting on|in person/i);

  const sourced = initHarness({ query: "brief me on the monument sign", connected: ["google"], todayIso: "2026-12-06" });
  sourced.userName = "Daniel Keene";
  sourced.evidence.push({
    id: "m1",
    source: "mail",
    title: "Quote For Monument Sign",
    text: "Daniel is waiting on Robert for the revised drawing. They met in person on November 25. The quote is $23,484.84.",
    score: 0.9,
  });
  applyModelOutput(sourced, {
    text: "Robert is waiting on Daniel. Daniel is waiting on Robert for the drawing. They met in person on November 25.",
    toolCalls: [],
  }, "answer");
  assert.match(sourced.answer || "", /you are waiting on Robert/i);
  assert.doesNotMatch(sourced.answer || "", /Robert is waiting on Daniel/);
});

test("a sign brief does not show scraped amount residue", () => {
  const state = initHarness({ query: "brief me on the monument sign for little elm", connected: ["google"], todayIso: "2026-11-27" });
  state.evidence.push({
    id: "m1",
    source: "mail",
    title: "Quote For Monument Sign",
    text: "Robert Hyman quoted $21,695. Internal sheet also lists $80, $13, $80,539, $43,674, $36,865, and $71,280.",
    score: 0.9,
  });
  applyModelOutput(state, { text: "Robert quoted $21,695 for the monument sign.\n\nAmounts in what I read: $80, $13, $80,539, $43,674, $36,865, $71,280.", toolCalls: [] }, "answer");
  assert.match(state.answer || "", /\$21,695/);
  assert.doesNotMatch(state.answer || "", /Amounts in what I read/);
  assert.doesNotMatch(state.answer || "", /\$80,539|\$71,280/);
});

test("a reply to Robert searches for him and will not draft onto someone else's thread", () => {
  const salad = initHarness({
    query: "draft a reply to robert saying go ahead with the starbucks style drawing",
    connected: ["google"],
    todayIso: "2026-12-06",
  });
  salad.evidence.push({
    id: "salad",
    source: "mail",
    title: "Salad and Go - GP Tour (Confirmed)",
    ref: "g0:1a2424171c1656d8",
    text: "From: tours@avisonyoung.com\nYour tour is confirmed.",
    score: 0.95,
    meta: { threadRef: "g0:1a2424171c1656d8", gmailThreadId: "1a2424171c1656d8", accountEmail: "daniel@boundariescoffee.com", subject: "Salad and Go - GP Tour (Confirmed)" },
  });
  applyModelOutput(salad, {
    text: "",
    toolCalls: [{ name: "email_draft", arguments: { to: "", subject: "Re: Starbucks Style Drawings", body: "Hi Robert, go ahead.", thread_ref: "1a2424171c1656d8" } }],
  });
  assert.equal(salad.phase, "gather");
  assert.equal(salad.emailDraft, undefined);
  assert.ok(salad.plan.some((step) => step.op === "search" && step.queries.some((q) => q.includes("robert"))));

  applyModelOutput(salad, {
    text: "",
    toolCalls: [{ name: "email_draft", arguments: { to: "", subject: "Re: Starbucks Style Drawings", body: "Hi Robert, go ahead.", thread_ref: "1a2424171c1656d8" } }],
  });
  assert.equal(salad.emailDraft, undefined);
  assert.match(salad.answer || "", /couldn't find an email thread with robert/i);
  assert.doesNotMatch(salad.answer || "", /1a2424171c1656d8/);

  const found = initHarness({
    query: "draft a reply to robert saying go ahead with the starbucks style drawing",
    connected: ["google"],
    todayIso: "2026-12-06",
  });
  found.evidence.push(
    {
      id: "salad",
      source: "mail",
      title: "Salad and Go - GP Tour (Confirmed)",
      ref: "g0:1a2424171c1656d8",
      text: "From: tours@avisonyoung.com\nConfirmed.",
      score: 0.99,
      meta: { threadRef: "g0:1a2424171c1656d8", gmailThreadId: "1a2424171c1656d8", subject: "Salad and Go - GP Tour (Confirmed)" },
    },
    {
      id: "sign",
      source: "mail",
      title: "Quote For Monument Sign-Little Elm",
      ref: "g0:1a20de84a50e3ce0",
      text: "From: Daniel Keene <daniel@boundariescoffee.com>\nTo: Robert Hyman <robert@lnssigns.com>\nStarbucks style drawing.",
      score: 0.4,
      meta: {
        threadRef: "g0:1a20de84a50e3ce0",
        gmailThreadId: "1a20de84a50e3ce0",
        accountEmail: "daniel@boundariescoffee.com",
        replyToEmail: "robert@lnssigns.com",
        subject: "Quote For Monument Sign-Little Elm",
      },
    },
  );
  applyModelOutput(found, {
    text: "",
    toolCalls: [{ name: "email_draft", arguments: { to: "", subject: "Re: Starbucks Style Drawings", body: "Hi Robert, go ahead.", thread_ref: "1a2424171c1656d8" } }],
  });
  assert.equal(found.emailDraft?.to, "robert@lnssigns.com");
  assert.equal(found.emailDraft?.gmailThreadId, "1a20de84a50e3ce0");
  assert.equal(found.emailDraft?.accountEmail, "daniel@boundariescoffee.com");
  assert.equal(found.emailDraft?.threadRef, "g0:1a20de84a50e3ce0");
  assert.match(found.emailDraft?.subject || "", /Quote For Monument Sign-Little Elm/);
});

test("a reply to Robert about the sign uses his thread, not a newer noreply notice", () => {
  const state = initHarness({
    query: "draft a reply to robert about the sign saying go ahead with the starbucks style drawing",
    connected: ["google"],
    todayIso: "2026-12-06",
  });
  state.evidence.push(
    {
      id: "xtra",
      source: "mail",
      title: "xtraCHEF QuickBooks Sales Journal Sync Status for Boundaries Coffee",
      ref: "g0:1a2490875a6110aa",
      text: "From: noreply@xtrachef-notification.com\nTo: daniel@boundariescoffee.com\nQuickBooks sync finished.",
      score: 0.99,
      meta: { threadRef: "g0:1a2490875a6110aa", gmailThreadId: "1a2490875a6110aa", accountEmail: "daniel@boundariescoffee.com", subject: "xtraCHEF QuickBooks Sales Journal Sync Status" },
    },
    {
      id: "sign",
      source: "mail",
      title: "Quote For Monument Sign-Little Elm",
      ref: "g0:1a20de84a50e3ce0",
      text: "From: Daniel Keene <daniel@boundariescoffee.com>\nTo: Robert Hyman <robert@lnssigns.com>\nSite plan attached. Starbucks style drawing.",
      score: 0.4,
      meta: {
        threadRef: "g0:1a20de84a50e3ce0",
        gmailThreadId: "1a20de84a50e3ce0",
        replyToEmail: "robert@lnssigns.com",
        accountEmail: "daniel@boundariescoffee.com",
        subject: "Quote For Monument Sign-Little Elm",
      },
    },
  );
  applyModelOutput(state, {
    text: "",
    toolCalls: [{ name: "email_draft", arguments: { to: "", subject: "", body: "Hi Robert, go ahead with the starbucks style drawing." } }],
  });
  assert.equal(state.emailDraft?.to, "robert@lnssigns.com");
  assert.equal(state.emailDraft?.threadRef, "g0:1a20de84a50e3ce0");
  assert.match(state.searched.join("\n"), /draft-thread: g0:1a20de84a50e3ce0 Quote For Monument Sign-Little Elm/);
  assert.doesNotMatch(state.emailDraft?.threadRef || "", /1a2490875a6110aa/);
  assert.doesNotMatch(state.emailDraft?.to || "", /hyman\.com|xtrachef|noreply/i);
});

test("live shapes: the monument quote thread beats the 2024 agreement, and #19413 is not an invoice", () => {
  const shapes = JSON.parse(readFileSync(new URL("./fixtures/live-shapes-invoice.json", import.meta.url), "utf8")) as {
    robertThreads: { gmailThreadId: string; subject: string; date: string; address?: string; bulk?: boolean; inReplyTo?: string }[];
    openInvoices: { id: string; amount: string; store: string }[];
    squareHtml: string;
  };
  const [agreement, quote, newsletter] = shapes.robertThreads;
  const draft = initHarness({
    query: "draft a reply to robert about the little elm monument sign quote",
    connected: ["google"],
    todayIso: "2026-12-06",
    history: [{ role: "assistant", text: "Quote For Monument Sign-Little Elm. Robert agreed to a site visit. The quote is $23,484.84." }],
  });
  draft.evidence.push(
    {
      id: "old",
      source: "mail",
      title: agreement.subject,
      ref: `g0:${agreement.gmailThreadId}`,
      date: agreement.date,
      text: "From: Robert Hyman <robert@lnssigns.com>\nPlease sign the agreement and send the deposit invoice for the Prosper and Celina signs.",
      score: 0.9,
      meta: { threadRef: `g0:${agreement.gmailThreadId}`, gmailThreadId: agreement.gmailThreadId, accountEmail: "daniel@boundariescoffee.com", replyToEmail: "robert@lnssigns.com", subject: agreement.subject },
    },
    {
      id: "quote",
      source: "mail",
      title: quote.subject,
      ref: `g0:${quote.gmailThreadId}`,
      date: quote.date,
      text: `From: Daniel Keene <daniel@boundariescoffee.com>\nTo: Robert Hyman <${quote.address}>\nStarbucks style drawing for the Little Elm monument sign. I'll see you tomorrow at 10:30.`,
      score: 0.5,
      meta: { threadRef: `g0:${quote.gmailThreadId}`, gmailThreadId: quote.gmailThreadId, accountEmail: "daniel@boundariescoffee.com", replyToEmail: quote.address, subject: quote.subject },
    },
    {
      id: "news",
      source: "mail",
      title: newsletter.subject,
      ref: `g0:${newsletter.gmailThreadId}`,
      date: newsletter.date,
      text: `From: news@mailchimp.com\nTo: daniel@boundariescoffee.com\nList-Unsubscribe: <mailto:unsub@mailchimp.com>\nList-Id: restaurant-show\nPrecedence: bulk\nIn-Reply-To: ${newsletter.inReplyTo}\nSign up for the show.`,
      score: 0.99,
      meta: { threadRef: `g0:${newsletter.gmailThreadId}`, gmailThreadId: newsletter.gmailThreadId, inReplyTo: newsletter.inReplyTo, subject: newsletter.subject },
    },
  );
  applyModelOutput(draft, {
    text: "",
    toolCalls: [{
      name: "email_draft",
      arguments: {
        to: "",
        subject: `Re: ${agreement.subject}`,
        body: "Hi Robert, I will sign the agreement and send the deposit invoice. I can pick up a check or take payment via ACH. Looking forward to the new opening.",
        thread_ref: agreement.gmailThreadId,
      },
    }],
  });
  assert.equal(draft.emailDraft?.gmailThreadId, quote.gmailThreadId);
  assert.notEqual(draft.emailDraft?.gmailThreadId, newsletter.gmailThreadId);
  assert.equal(draft.emailDraft?.to, quote.address);
  assert.doesNotMatch(draft.emailDraft?.body || "", /deposit|agreement|pick up a check|ACH|new opening/i);

  const fresh = initHarness({
    query: "draft a reply to robert about the little elm monument sign quote",
    connected: ["google"],
    todayIso: "2026-12-06",
  });
  fresh.evidence.push(...draft.evidence);
  applyModelOutput(fresh, {
    text: "",
    toolCalls: [{
      name: "email_draft",
      arguments: { to: "", subject: newsletter.subject, body: "Hi Robert, looking forward to the new opening.", thread_ref: newsletter.gmailThreadId },
    }],
  });
  assert.equal(fresh.emailDraft?.gmailThreadId, quote.gmailThreadId);
  assert.equal(fresh.emailDraft?.to, quote.address);
  assert.doesNotMatch(fresh.emailDraft?.body || "", /new opening/i);

  const html = shapes.squareHtml;
  const text = mailTextForModel(`Hello Daniel Keene, You have received an invoice of $753.75 from Tacos Y Rocky.\n\n${htmlToText(html)}`);
  const digest = text.split("Invoices in this message:")[1] || "";
  assert.match(digest, /Invoice #1922 \| \$753\.75 \| Prosper \| open/);
  assert.doesNotMatch(digest, /19413|4562\.08|4,562\.08/);
  const owe = initHarness({ query: "do i owe tacos y rocky anything", connected: ["google"], todayIso: "2026-12-06" });
  const reminders = shapes.openInvoices.map((row) => row.id === "1922"
    ? text
    : mailTextForModel(`Tacos Y Rocky\nYou have an invoice waiting (#${row.id})\nOverdue since December 2, 2026\nTotal Due $${row.amount}\n${row.store}`));
  for (const [i, body] of reminders.entries()) {
    const row = shapes.openInvoices[i];
    owe.evidence.push({ id: `sq${row.id}`, source: "mail", title: `You have an invoice waiting (#${row.id})`, text: body, score: 0.9 });
  }
  applyModelOutput(owe, {
    text: ["$1,232.25 is the total.", ...shapes.openInvoices.map((row) => `$${row.amount} (#${row.id}) is ${row.store}.`), "$4562.08 (#19413) is Prosper."].join("\n"),
    toolCalls: [],
  }, "answer");
  for (const row of shapes.openInvoices) {
    assert.match(owe.answer || "", new RegExp(row.amount.replace(".", "\\.")));
    assert.match(owe.answer || "", new RegExp(`#${row.id}`));
  }
  assert.match(owe.answer || "", /Total due \$2,500\.20/);
  assert.doesNotMatch(owe.answer || "", /19413|4562\.08|4,562\.08|1,232\.25/);
});

test("a Square reminder does not turn adjacent HTML digits into an extra invoice", () => {
  const html = [
    "<div>Tacos y Rocky Invoice - Prosper 11/23/2026</div>",
    "<p>Boundaries Coffee - Prosper</p>",
    "<p>You have an invoice waiting (#1922)</p>",
    "<p>Overdue since November 25, 2026</p>",
    "<table><tr><td>45</td><td>62.08</td></tr><tr><td>Harrison #19413</td><td>$863.84</td></tr></table>",
    "<p>Total Due</p><p>$753.75</p>",
  ].join("");
  const plain = "Hello Daniel Keene, You have received an invoice of $753.75 from Tacos Y Rocky. Pay at: https://squareup.com/pay/example";
  const text = mailTextForModel(`${plain}\n\n${htmlToText(html)}`);
  assert.match(text, /Invoice #1922 \| \$753\.75 \| Prosper \| open/);
  const digest = text.split("Invoices in this message:")[1] || "";
  assert.doesNotMatch(digest, /19413|4562\.08|863\.84/);
  const owe = initHarness({ query: "do i owe tacos y rocky anything", connected: ["google"], todayIso: "2026-12-06" });
  owe.evidence.push({ id: "sq", source: "mail", title: "You have an invoice waiting (#1922)", text, score: 0.9 });
  applyModelOutput(owe, { text: "$753.75 (#1922) is Prosper.\n$4562.08 (#19413) is Prosper.", toolCalls: [] }, "answer");
  assert.match(owe.answer || "", /\$753\.75/);
  assert.match(owe.answer || "", /#1922/);
  assert.doesNotMatch(owe.answer || "", /19413|4562\.08/);
});

test("Square invoice HTML supplies the store and number the short plain part leaves out", () => {
  const plain = "Hello Daniel Keene, You have received an invoice of $753.75 from Tacos Y Rocky. Pay at: https://squareup.com/pay/example";
  const html = [
    "Tacos y Rocky Invoice - Prosper 11/23/2026",
    "Boundaries Coffee - Prosper",
    "You have an invoice waiting (#1922)",
    "Overdue since November 25, 2026",
    "Total Due $753.75",
  ].join("\n");
  const body = pickRicherBody(plain, html);
  assert.match(body, /#1922/);
  assert.match(body, /Prosper/);
  assert.match(body, /Overdue since November 25/);
  const text = mailTextForModel(body);
  assert.match(text, /Invoice #1922 \| \$753\.75 \| Prosper \| open/);
  const receipt = mailTextForModel("You paid an invoice! (#1771)\nProsper\nTotal Due $100.00");
  assert.match(receipt, /Invoice #1771 \| \$100\.00 \| Prosper \| paid/);
  const labeledPaid = mailTextForModel("Invoice #1800\nTotal: $40.00\nProsper\nStatus: Paid");
  assert.match(labeledPaid, /\| open/);
  assert.doesNotMatch(labeledPaid, /\| paid/);
});

test("an owe ask reads each open Square invoice once, including reminders past the first eight threads", async () => {
  const titles = [
    "You have an invoice waiting (#1940)",
    "You have an invoice waiting (#1940)",
    "You have an invoice waiting (#1939)",
    "Tacos y Rocky Invoices - Prosper 11/23 & 11/30",
    "Tacos y Rocky Invoices - Little Elm 11/23 & 11/30",
    "pack prosper",
    "pack little elm",
    "You have an invoice waiting (#1923)",
    "You have an invoice waiting (#1922)",
    "You paid an invoice! (#1771)",
  ];
  const reads: string[] = [];
  const state = initHarness({ query: "do i owe tacos y rocky anything", connected: ["google"], todayIso: "2026-12-06" });
  await advance(state, {
    tools: {
      async search(source: SourceKind) {
        if (source !== "mail") return { ok: true, hits: [] };
        return { ok: true, hits: titles.map((title, i) => ({ title, ref: `g0:${i}`, snippet: "Tacos Y Rocky invoice" })) };
      },
      async read(_source, ref) {
        reads.push(String(ref));
        const title = titles[Number(String(ref).split(":")[1])] || "Invoice";
        return { ok: true, title, text: `${title}\nTotal Due $10.00\nProsper\nOverdue since November 25, 2026. `.repeat(4) };
      },
    },
    runNamed: async () => { throw new Error("no tools"); },
  });
  const readTitles = reads.map((ref) => titles[Number(ref.split(":")[1])]);
  for (const id of ["1940", "1939", "1923", "1922"]) assert.ok(readTitles.some((title) => title.includes(`#${id}`)), id);
  assert.equal(readTitles.filter((title) => title.includes("#1940")).length, 1);
});

test("a planned site visit is not reported as a meeting that already happened, and calendar links stay real", () => {
  const visit = formatCalendarHit({
    id: "visit",
    summary: "Site visit with Robert Hyman",
    htmlLink: "https://www.google.com/calendar/event?eid=qfc6ljvdkbmq4obsohpvfokvms",
    start: { dateTime: "2026-11-25T10:30:00-06:00" },
    end: { dateTime: "2026-11-25T11:30:00-06:00" },
  });
  const state = initHarness({ query: "brief me on the monument sign", connected: ["google"], todayIso: "2026-12-06" });
  state.evidence.push(
    {
      id: "m1",
      source: "mail",
      title: "Quote For Monument Sign-Little Elm",
      text: "Robert Hyman: I'll see you tomorrow at 10:30 at Little Elm. The quote is $23,484.84 with tax, $21,695 installed.",
      score: 0.9,
    },
    {
      id: "cal",
      source: "calendar",
      title: "Site visit with Robert Hyman",
      url: visit.url,
      text: `${visit.body}\nAfter this meeting he will measure and photograph the front at Prosper.`,
      score: 0.8,
    },
  );
  applyModelOutput(state, {
    text: "You met Robert in person at Little Elm on November 25. The quote is $23,484.84. [Site visit](https://calendar.google.com/calendar/u/0/r/eventedit?text=Site%20visit&dates=20261125T103000).",
    toolCalls: [],
  }, "answer");
  assert.match(state.answer || "", /\$23,484\.84/);
  assert.doesNotMatch(state.answer || "", /you met|in person|eventedit/i);
  assert.match(state.answer || "", /calendar\/event\?eid=qfc6ljvdkbmq4obsohpvfokvms/);

  const agreed = initHarness({ query: "brief me on the monument sign", connected: ["google"], todayIso: "2026-12-06" });
  agreed.evidence.push({
    id: "m1",
    source: "mail",
    title: "Quote For Monument Sign-Little Elm",
    text: "Robert Hyman: I'll see you tomorrow at 10:30 at Little Elm.",
    score: 0.9,
  });
  agreed.evidence.push({
    id: "cal",
    source: "calendar",
    title: "Site visit with Robert Hyman",
    text: "2026-11-25 10:30–11:30 (10:30 AM–11:30 AM) — Site visit with Robert Hyman at Little Elm",
    score: 0.8,
  });
  agreed.evidence[0].text += "\nDate: Nov 24, 2026, 8:13 AM CT\nDate: Nov 20, 2026, 10:32 AM CT\nDaniel: Proceed. Site plan attached.";
  applyModelOutput(agreed, {
    text: "They agreed to meet at Little Elm on Nov 24 at 8:13 AM. They also agreed to meet on Nov 20 at 10:32 AM. The site plan still needs confirming and sending. Next steps: Confirm the meeting details with Robert Hyman. The visit is tentatively scheduled. It is pending a site meeting.",
    toolCalls: [],
  }, "answer");
  assert.match(agreed.answer || "", /agreed to meet/i);
  assert.match(agreed.answer || "", /Little Elm/);
  assert.match(agreed.answer || "", /Nov 25/);
  assert.match(agreed.answer || "", /10:30 AM/);
  assert.match(agreed.answer || "", /sent the site plan/i);
  assert.doesNotMatch(agreed.answer || "", /8:13|10:32|met at|waiting to meet|needs confirming|needs sending|confirm the meeting|tentatively|pending a site meeting/i);
});

test("a status brief that already read its threads writes once instead of starting another tool round", async () => {
  const state = initHarness({ query: "brief me on the monument sign for little elm", connected: ["google"], todayIso: "2026-11-27" });
  state.plan = [];
  state.evidence.push({
    id: "m1",
    source: "mail",
    title: "Quote For Monument Sign-Little Elm",
    text: "Robert Hyman quoted $21,695 installed. ".repeat(6),
    score: 0.9,
  });
  const next = await advance(state, {
    tools: { async search() { throw new Error("gather already finished"); }, async read() { throw new Error("no read"); } },
    runNamed: async () => { throw new Error("no tools"); },
  });
  assert.equal(next.kind, "model");
  if (next.kind !== "model") return;
  assert.equal(next.request.protocol, "none");
  assert.equal(next.request.purpose, "answer");
  applyModelOutput(state, { text: "", toolCalls: [{ name: "email_search", arguments: { query: "monument sign" } }] }, next.request.purpose);
  assert.notEqual(state.phase, "tools");
  assert.equal(state.phase, "synth");
});

test("draft debug is on for preview QA and off in production", () => {
  const prevDebug = process.env.HATCH_DRAFT_DEBUG;
  const prevEnv = process.env.VERCEL_ENV;
  delete process.env.HATCH_DRAFT_DEBUG;
  process.env.VERCEL_ENV = "production";
  assert.equal(draftDebugEnabled(), false);
  process.env.VERCEL_ENV = "preview";
  assert.equal(draftDebugEnabled(), true);
  process.env.HATCH_DRAFT_DEBUG = "0";
  assert.equal(draftDebugEnabled(), false);
  process.env.HATCH_DRAFT_DEBUG = "1";
  process.env.VERCEL_ENV = "production";
  assert.equal(draftDebugEnabled(), true);
  if (prevDebug === undefined) delete process.env.HATCH_DRAFT_DEBUG;
  else process.env.HATCH_DRAFT_DEBUG = prevDebug;
  if (prevEnv === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = prevEnv;
});

test("the chat loop reads the monument quote even when relevance ranks the 2024 agreement first", async () => {
  const prevDebug = process.env.HATCH_DRAFT_DEBUG;
  process.env.HATCH_DRAFT_DEBUG = "1";
  const quote = "1a20de84a50e3ce0";
  const agreement = "192c48a0bc68177a";
  const reads: string[] = [];
  const hits = [
    { title: "Re: Agreement For Signage Attached", ref: `g0:${agreement}`, date: "2024-10-25", from: "Robert Hyman <robert@lnssigns.com>", replyTo: "robert@lnssigns.com", snippet: "Please sign the agreement and send a check." },
    { title: "Signage invoice follow up", ref: "g0:signage-follow", date: "2026-06-01", from: "Robert Hyman <robert@lnssigns.com>", replyTo: "robert@lnssigns.com", snippet: "signage balance" },
    { title: "Re: drawings", ref: "g0:drawings", date: "2026-08-01", from: "Robert Hyman <robert@lnssigns.com>", replyTo: "robert@lnssigns.com", snippet: "drawings" },
    { title: "Re: 10 Days Out from the Show... Texas Restaurant Industry Update", ref: "g0:19f25b53e43bdcc1", date: "2026-12-04", from: "news@mailchimp.com", headers: "List-Unsubscribe: <mailto:unsub@mailchimp.com>\nPrecedence: bulk\nIn-Reply-To: <campaign@mail.mcsv.net>", snippet: "Texas restaurant show" },
    { title: "Quote For Monument Sign-Little Elm", ref: `g0:${quote}`, date: "2025-11-25", from: "Daniel Keene <daniel@boundariescoffee.com>", replyTo: "robert@lnssigns.com", headers: "From: Daniel Keene <daniel@boundariescoffee.com>\nTo: Robert Hyman <robert@lnssigns.com>", snippet: "site plan" },
    { title: "Lunch", ref: "g0:lunch", date: "2026-09-01", from: "Robert Hyman <robert@lnssigns.com>", replyTo: "robert@lnssigns.com", snippet: "lunch tomorrow" },
  ];
  const state = initHarness({ query: "draft a reply to robert about the sign", connected: ["google"], todayIso: "2026-12-06" });
  const result = await runToCompletion(state, {
    tools: {
      async search(source: SourceKind) {
        if (source !== "mail") return { ok: true, hits: [] };
        return { ok: true, hits };
      },
      async read(_source, ref) {
        reads.push(String(ref));
        const id = String(ref).split(":")[1];
        if (id === quote) {
          return {
            ok: true,
            title: "Quote For Monument Sign-Little Elm",
            date: "2025-11-25",
            text: "From: Daniel Keene <daniel@boundariescoffee.com>\nTo: Robert Hyman <robert@lnssigns.com>\nI'll see you tomorrow at 10:30 at Little Elm. Site plan attached.",
            meta: { gmailThreadId: quote, threadRef: `g0:${quote}`, replyToEmail: "robert@lnssigns.com", accountEmail: "daniel@boundariescoffee.com", subject: "Quote For Monument Sign-Little Elm" },
          };
        }
        return {
          ok: true,
          title: "Re: Agreement For Signage Attached",
          date: "2024-10-25",
          text: "From: Robert Hyman <robert@lnssigns.com>\nPlease sign the agreement and send a check or ACH for payment.",
          meta: { gmailThreadId: id, threadRef: String(ref), replyToEmail: "robert@lnssigns.com", accountEmail: "daniel@boundariescoffee.com", subject: "Re: Agreement For Signage Attached" },
        };
      },
    },
    runNamed: async () => { throw new Error("the draft is built by the harness, not by running email_draft"); },
    model: async () => ({
      text: "",
      toolCalls: [{
        name: "email_draft",
        arguments: {
          to: "",
          subject: "Re: Agreement For Signage Attached",
          thread_ref: agreement,
          body: "Hi Robert, I can send a check or ACH for payment. I'll also send over payment via ACH. I'll date and email back the signed agreement.",
        },
      }],
    }),
  });
  if (prevDebug === undefined) delete process.env.HATCH_DRAFT_DEBUG;
  else process.env.HATCH_DRAFT_DEBUG = prevDebug;
  assert.ok(reads.includes(`g0:${quote}`), `reads were ${reads.join(", ")}`);
  assert.equal(result.emailDraft?.gmailThreadId, quote);
  assert.notEqual(result.emailDraft?.gmailThreadId, agreement);
  assert.equal(result.emailDraft?.to, "robert@lnssigns.com");
  assert.equal(result.emailDraft?.debug?.chosenId, quote);
  assert.ok((result.emailDraft?.debug?.drops.length || 0) >= 2);
  assert.ok(result.emailDraft?.debug?.candidates.some((row) => row.id === agreement));
  assert.doesNotMatch(result.emailDraft?.body || "", /check|ACH|payment|signed agreement/i);
});

test("a newer city thread loses to the cited Daniel and Robert quote", async () => {
  const prevDebug = process.env.HATCH_DRAFT_DEBUG;
  process.env.HATCH_DRAFT_DEBUG = "1";
  const quote = "1a20de84a50e3ce0";
  const city = "1a238aff00fbd5e8";
  const decoy = "1a2dec0a00000001";
  const self = "daniel@boundariescoffee.com";
  const robert = "robert@lnssigns.com";
  const fillers = Array.from({ length: 9 }, (_, i) => {
    const id = `1a2f11100000000${i}`;
    return {
      id,
      title: `Monument Sign note ${i + 1}`,
      date: `2026-11-${String(10 + i).padStart(2, "0")}`,
      headers: `From: Robert Hyman <${robert}>\nTo: clerk${i}@littleelm.gov\nCc: Daniel Keene <${self}>`,
    };
  });
  const threads = [
    { id: city, title: "From Robert Hyman Regarding Monument Sign-Boundaries", date: "2026-12-02", headers: `From: Robert Hyman <${robert}>\nTo: Chris Chessong <chessong@littleelm.gov>\nCc: Daniel Keene <${self}>` },
    { id: decoy, title: "Re: Monument Sign permit check-in", date: "2026-12-03", headers: `From: Daniel Keene <${self}>\nTo: Robert Hyman <${robert}>` },
    { id: quote, title: "Quote For Monument Sign-Little Elm", date: "2025-11-25", headers: `From: Daniel Keene <${self}>\nTo: Robert Hyman <${robert}>\nI'll see you tomorrow at 10:30.\n\nFrom: Robert Hyman <${robert}>\nTo: Daniel Keene <${self}>` },
    ...fillers,
  ];
  assert.equal(threads.length, 12);
  const state = initHarness({
    query: "draft a reply to robert about the sign",
    connected: ["google"],
    todayIso: "2026-12-06",
    history: [
      { role: "user", text: "brief me on the monument sign" },
      { role: "assistant", text: "The latest note is about the monument sign. Nothing says who is waiting." },
    ],
    anchor: {
      topic: "monument sign",
      people: ["Robert Hyman"],
      emails: [robert],
      subjects: ["From Robert Hyman Regarding Monument Sign-Boundaries"],
      refs: [`g0:${city}`],
      fileRefs: [],
    },
    priorAnchors: [{
      topic: "sign",
      people: ["Robert Hyman"],
      emails: [robert],
      subjects: ["Older thread"],
      refs: [`g0:${quote}`],
      fileRefs: [],
    }],
  });
  const result = await runToCompletion(state, {
    tools: {
      async search(source: SourceKind) {
        if (source !== "mail") return { ok: true, hits: [] };
        return {
          ok: true,
          hits: threads.map((row) => ({
            title: row.title,
            ref: `g0:${row.id}`,
            date: row.date,
            from: row.headers.split("\n")[0].replace(/^From:\s*/i, ""),
            replyTo: robert,
            headers: row.headers,
            accountEmail: self,
            snippet: "monument sign",
          })),
        };
      },
      async read(_source, ref) {
        const row = threads.find((item) => `g0:${item.id}` === ref);
        return {
          ok: true,
          title: row?.title || "Thread",
          date: row?.date,
          text: `${row?.headers || ""}\nThe message is about the monument sign.`,
          meta: { gmailThreadId: row?.id, threadRef: String(ref), replyToEmail: robert, accountEmail: self, subject: row?.title },
        };
      },
    },
    runNamed: async () => { throw new Error("drafts are built in the harness"); },
    model: async () => ({
      text: "",
      toolCalls: [{
        name: "email_draft",
        arguments: {
          to: "chessong@littleelm.gov",
          subject: "Re: From Robert Hyman Regarding Monument Sign-Boundaries",
          thread_ref: city,
          body: "I've reviewed the site plan and the Starbucks style drawing looks great. Please go ahead with it. I look forward to seeing the final design.",
        },
      }],
    }),
  });
  if (prevDebug === undefined) delete process.env.HATCH_DRAFT_DEBUG;
  else process.env.HATCH_DRAFT_DEBUG = prevDebug;
  const debug = result.emailDraft?.debug;
  assert.equal(result.emailDraft?.gmailThreadId, quote);
  assert.equal(debug?.chosenId, quote);
  assert.equal(debug?.candidates.find((row) => row.id === quote)?.correspondent, "direct");
  assert.equal(debug?.candidates.find((row) => row.id === city)?.correspondent, "third");
  assert.ok((debug?.candidates.find((row) => row.id === quote)?.score || 0) > (debug?.candidates.find((row) => row.id === city)?.score || 0));
  assert.equal(result.emailDraft?.to, robert);
  assert.doesNotMatch(result.emailDraft?.body || "", /reviewed|looks great|go ahead|look forward|final design/i);
  assert.match(result.emailDraft?.body || "", /following up/i);
});

test("a sign brief states the visit once, keeps Nov 25, and does not invent a review or a wait", async () => {
  const state = initHarness({ query: "who is waiting on who with the sign", connected: ["google"], todayIso: "2026-12-06" });
  state.plan = [];
  state.evidence.push({
    id: "m1",
    source: "mail",
    title: "Quote For Monument Sign-Little Elm",
    text: "Robert Hyman: I'll see you tomorrow at 10:30 at Little Elm.\n2026-11-25 10:30–11:30 (10:30 AM–11:30 AM)\nSite visit with Robert Hyman at Little Elm\nDaniel: Proceed. Site plan attached.",
    score: 0.9,
  });
  const result = await runToCompletion(state, {
    tools: { async search() { return { ok: true, hits: [] }; }, async read() { return { ok: true, text: "" }; } },
    runNamed: async () => { throw new Error("no tools"); },
    model: async () => ({
      text: "They agreed to meet at Little Elm at 10:30. They agreed to meet at Little Elm at 10:30. They agreed to meet at Little Elm at 10:30. Robert is waiting on Daniel. Robert Hyman will proceed with the drawing once the site plan is reviewed. The update is with a site meeting completed.",
      toolCalls: [],
    }),
  });
  const answer = result.text || "";
  assert.equal((answer.match(/agreed to meet/gi) || []).length, 1);
  assert.match(answer, /Nov 25/);
  assert.match(answer, /10:30 AM/);
  assert.match(answer, /nothing in the thread says anyone is waiting/i);
  assert.match(answer, /sent the site plan/i);
  assert.doesNotMatch(answer, /reviewed|completed|waiting on/i);
});

test("a draft keeps the grounded proceed clause and names the thread topic when nothing else survives", async () => {
  const quote = "1a20de84a50e3ce0";
  const self = "daniel@boundariescoffee.com";
  const robert = "robert@lnssigns.com";
  const thread = `From: Robert Hyman <${robert}>\nTo: Daniel Keene <${self}>\nDate: Tue, 25 Nov 2025 10:30:00 -0600\nReady to proceed with the Starbucks style drawing for the monument sign.`;
  const state = initHarness({ query: "draft a reply to robert about the sign", connected: ["google"], todayIso: "2026-12-06" });
  const result = await runToCompletion(state, {
    tools: {
      async search(source: SourceKind) {
        if (source !== "mail") return { ok: true, hits: [] };
        return { ok: true, hits: [{ title: "Quote For Monument Sign-Little Elm", ref: `g0:${quote}`, date: "2025-11-25T10:30:00-06:00", from: `Robert Hyman <${robert}>`, replyTo: robert, headers: `From: Robert Hyman <${robert}>\nTo: Daniel Keene <${self}>`, accountEmail: self, snippet: "Starbucks style drawing" }] };
      },
      async read() {
        return { ok: true, title: "Quote For Monument Sign-Little Elm", date: "2025-11-25T10:30:00-06:00", text: thread, meta: { gmailThreadId: quote, threadRef: `g0:${quote}`, replyToEmail: robert, accountEmail: self, subject: "Quote For Monument Sign-Little Elm" } };
      },
    },
    runNamed: async () => { throw new Error("drafts are built in the harness"); },
    model: async () => ({
      text: "",
      toolCalls: [{ name: "email_draft", arguments: { to: robert, subject: "Re: Quote", body: "I've reviewed the site plan and I'm ready to proceed with the Starbucks style drawing. Please go ahead with the design as discussed." } }],
    }),
  });
  const body = result.emailDraft?.body || "";
  assert.match(body, /ready to proceed with the Starbucks style drawing/i);
  assert.doesNotMatch(body, /I've reviewed|go ahead|as discussed/i);

  const empty = initHarness({ query: "draft a reply to robert about the sign", connected: ["google"], todayIso: "2026-12-06" });
  const fallback = await runToCompletion(empty, {
    tools: {
      async search(source: SourceKind) {
        if (source !== "mail") return { ok: true, hits: [] };
        return { ok: true, hits: [{ title: "Quote For Monument Sign-Little Elm", ref: `g0:${quote}`, date: "2025-11-25T10:30:00-06:00", from: `Robert Hyman <${robert}>`, replyTo: robert, headers: `From: Robert Hyman <${robert}>\nTo: Daniel Keene <${self}>`, accountEmail: self, snippet: "drawing" }] };
      },
      async read() {
        return { ok: true, title: "Quote For Monument Sign-Little Elm", date: "2025-11-25T10:30:00-06:00", text: `From: Robert Hyman <${robert}>\nTo: Daniel Keene <${self}>\nSee the Starbucks style drawing for the monument sign.`, meta: { gmailThreadId: quote, replyToEmail: robert, accountEmail: self, subject: "Quote For Monument Sign-Little Elm" } };
      },
    },
    runNamed: async () => { throw new Error("drafts are built in the harness"); },
    model: async () => ({ text: "", toolCalls: [{ name: "email_draft", arguments: { to: robert, subject: "Re: Quote", body: "Please go ahead with the design as discussed." } }] }),
  });
  assert.match(fallback.emailDraft?.body || "", /Starbucks style drawing/);
  assert.match(fallback.emailDraft?.body || "", /monument sign/);
  assert.doesNotMatch(fallback.emailDraft?.body || "", /go ahead|as discussed/i);
});

test("subject topic hits outrank a newer thread, and a later timestamp breaks a same-day tie", async () => {
  const prevDebug = process.env.HATCH_DRAFT_DEBUG;
  process.env.HATCH_DRAFT_DEBUG = "1";
  const self = "daniel@boundariescoffee.com";
  const robert = "robert@lnssigns.com";
  const older = "1a20de84a50e3ce0";
  const newer = "1a238aff00fbd5e8";
  const morning = "1a2aaa0000000001";
  const evening = "1a2bbb0000000002";
  const pair = async (rows: { id: string; title: string; date: string; text: string }[]) => {
    const state = initHarness({ query: "draft a reply to robert about the monument sign", connected: ["google"], todayIso: "2026-12-06" });
    return runToCompletion(state, {
      tools: {
        async search(source: SourceKind) {
          if (source !== "mail") return { ok: true, hits: [] };
          return { ok: true, hits: rows.map((row) => ({ title: row.title, ref: `g0:${row.id}`, date: row.date, from: `Robert Hyman <${robert}>`, replyTo: robert, headers: `From: Robert Hyman <${robert}>\nTo: Daniel Keene <${self}>`, accountEmail: self, snippet: row.title })) };
        },
        async read(_source, ref) {
          const row = rows.find((item) => `g0:${item.id}` === ref)!;
          return { ok: true, title: row.title, date: row.date, text: `From: Robert Hyman <${robert}>\nTo: Daniel Keene <${self}>\nDate: ${row.date}\n${row.text}`, meta: { gmailThreadId: row.id, replyToEmail: robert, accountEmail: self, subject: row.title } };
        },
      },
      runNamed: async () => { throw new Error("drafts are built in the harness"); },
      model: async () => ({ text: "", toolCalls: [{ name: "email_draft", arguments: { to: robert, subject: "Re:", body: "Hi Robert, thanks." } }] }),
    });
  };
  const byTopic = await pair([
    { id: newer, title: "Hello from Robert", date: "2026-12-02T18:00:00Z", text: "A short note." },
    { id: older, title: "Quote For Monument Sign-Little Elm", date: "2025-11-25T10:30:00Z", text: "The monument sign quote." },
  ]);
  assert.equal(byTopic.emailDraft?.gmailThreadId, older);
  const topicScore = byTopic.emailDraft?.debug?.candidates.find((row) => row.id === older)?.score || 0;
  const newerScore = byTopic.emailDraft?.debug?.candidates.find((row) => row.id === newer)?.score || 0;
  assert.ok(topicScore > newerScore);
  assert.notEqual(topicScore, newerScore);

  const byTime = await pair([
    { id: morning, title: "Monument Sign morning", date: "2026-12-02T08:13:00Z", text: "Morning note about the monument sign." },
    { id: evening, title: "Monument Sign evening", date: "2026-12-02T18:40:00Z", text: "Evening note about the monument sign." },
  ]);
  assert.equal(byTime.emailDraft?.gmailThreadId, evening);
  const morningScore = byTime.emailDraft?.debug?.candidates.find((row) => row.id === morning)?.score || 0;
  const eveningScore = byTime.emailDraft?.debug?.candidates.find((row) => row.id === evening)?.score || 0;
  assert.ok(eveningScore > morningScore);
  if (prevDebug === undefined) delete process.env.HATCH_DRAFT_DEBUG;
  else process.env.HATCH_DRAFT_DEBUG = prevDebug;
});

test("a sign brief omits next steps the sources do not state and keeps one dated visit", async () => {
  const state = initHarness({ query: "brief me on the monument sign", connected: ["google"], todayIso: "2026-12-06" });
  state.plan = [];
  state.evidence.push(
    {
      id: "quote",
      source: "mail",
      title: "Quote For Monument Sign-Little Elm",
      text: "Robert Hyman: I'll see you tomorrow at 10:30 at Little Elm.\nDaniel: Proceed. Site plan attached.",
      score: 0.8,
    },
    {
      id: "cal",
      source: "calendar",
      title: "Site visit",
      text: "2026-11-25 10:30–11:30 (10:30 AM–11:30 AM)\nSite visit with Robert Hyman at Little Elm",
      score: 0.7,
    },
    {
      id: "city",
      source: "mail",
      title: "From Robert Hyman Regarding Monument Sign-Boundaries",
      date: "2026-12-02",
      text: "From: Robert Hyman <robert@lnssigns.com>\nTo: Chris Chessong <chessong@littleelm.gov>\nThe drawing shows the address-number criteria for the monument sign.",
      score: 0.9,
    },
  );
  const result = await runToCompletion(state, {
    tools: { async search() { return { ok: true, hits: [] }; }, async read() { return { ok: true, text: "" }; } },
    runNamed: async () => { throw new Error("no tools"); },
    model: async () => ({
      text: "They agreed to meet at Little Elm at 10:30. They agreed to meet at Little Elm on Nov 24 at 8:13 AM. Robert Hyman will create a drawing based on the site meeting. He needs to review and approve the final drawing before Robert can proceed with manufacturing and installation. Robert submitted a permit application to the city of Little Elm on December 2. Next steps: Awaiting permit approval. The next step is for the city to review and approve the permit.",
      toolCalls: [],
    }),
  });
  const answer = result.text || "";
  assert.equal((answer.match(/agreed to meet/gi) || []).length, 1);
  assert.match(answer, /Nov 25/);
  assert.match(answer, /10:30 AM/);
  assert.equal((answer.match(/sent the site plan/gi) || []).length, 1);
  assert.doesNotMatch(answer, /permit|awaiting|manufactur|installation|next step|create a drawing|needs to review/i);
});

test("a sign-off alone does not block the topic fallback, and 'as discussed' does not drop a proceed sentence", async () => {
  const quote = "1a20de84a50e3ce0";
  const self = "daniel@boundariescoffee.com";
  const robert = "robert@lnssigns.com";
  const thread = `From: Robert Hyman <${robert}>\nTo: Daniel Keene <${self}>\nPlease proceed with the Starbucks style drawing for the monument sign.`;
  const run = (body: string) => {
    const state = initHarness({ query: "draft a reply to robert about the sign", connected: ["google"], todayIso: "2026-12-06" });
    return runToCompletion(state, {
      tools: {
        async search(source: SourceKind) {
          if (source !== "mail") return { ok: true, hits: [] };
          return { ok: true, hits: [{ title: "Quote For Monument Sign-Little Elm", ref: `g0:${quote}`, date: "2025-11-25T16:30:00Z", from: `Robert Hyman <${robert}>`, replyTo: robert, headers: `From: Robert Hyman <${robert}>\nTo: Daniel Keene <${self}>`, accountEmail: self, snippet: "Starbucks style drawing" }] };
        },
        async read() {
          return { ok: true, title: "Quote For Monument Sign-Little Elm", date: "2025-11-25T16:30:00Z", text: thread, meta: { gmailThreadId: quote, threadRef: `g0:${quote}`, replyToEmail: robert, accountEmail: self, subject: "Quote For Monument Sign-Little Elm" } };
        },
      },
      runNamed: async () => { throw new Error("drafts are built in the harness"); },
      model: async () => ({ text: "", toolCalls: [{ name: "email_draft", arguments: { to: robert, subject: "Re: Quote For Monument Sign-Little Elm", thread_ref: quote, body } }] }),
    });
  };
  const phone = await run("Please proceed with the Starbucks style drawing as discussed.\n\nBest regards,\nDaniel.");
  assert.match(phone.emailDraft?.body || "", /proceed with the Starbucks style drawing/i);
  assert.doesNotMatch(phone.emailDraft?.body || "", /as discussed/i);
  const onlySignOff = await run("Best regards,\nDaniel.");
  assert.match(onlySignOff.emailDraft?.body || "", /Starbucks style drawing/);
  assert.match(onlySignOff.emailDraft?.body || "", /monument sign/);
  assert.doesNotMatch(onlySignOff.emailDraft?.body || "", /best regards/i);
});

test("live sign-brief turns drop 'is waiting for', keep Nov 25 once, and do not repeat the site plan", async () => {
  const source = "Robert Hyman: I'll see you tomorrow at 10:30 at Little Elm.\nNov 25\n10:30 AM–11:30 AM\nSite visit with Robert Hyman at Little Elm\nDaniel: Proceed. Site plan attached.";
  const run = (query: string, text: string) => {
    const state = initHarness({ query, connected: ["google"], todayIso: "2026-12-06" });
    state.userName = "Daniel Keene";
    state.plan = [];
    state.evidence.push({ id: "m", source: "mail", title: "Quote For Monument Sign-Little Elm", text: source, score: 0.9 });
    return runToCompletion(state, {
      tools: { async search() { return { ok: true, hits: [] }; }, async read() { return { ok: true, text: "" }; } },
      runNamed: async () => { throw new Error("no tools"); },
      model: async () => ({ text, toolCalls: [] }),
    });
  };
  const turn2 = await run("what is the next step on the monument sign", "Daniel provided the site plan on Nov 24 and is waiting for Robert to proceed with the monument sign design and installation. They agreed to meet at Little Elm at 10:30.");
  const turn2Text = turn2.text || "";
  assert.doesNotMatch(turn2Text, /waiting for|is waiting|\bDaniel\b/i);
  assert.match(turn2Text, /Nov 25/);
  assert.equal((turn2Text.match(/agreed to meet/gi) || []).length, 1);
  assert.equal((turn2Text.match(/sent the site plan/gi) || []).length, 1);
  const turn4 = await run("did the site plan go out", "Yes, you sent the site plan on Nov 25. They agreed to meet at Little Elm at 10:30. The site plan was already sent. They agreed to meet at Little Elm at 10:30.");
  const turn4Text = turn4.text || "";
  assert.equal((turn4Text.match(/agreed to meet/gi) || []).length, 1);
  assert.equal((turn4Text.match(/site plan/gi) || []).length, 1);
  assert.match(turn4Text, /Nov 25/);
  assert.doesNotMatch(turn4Text, /already sent/i);
});

test("phone draft keeps the Starbucks sentence and does not treat 'The site plan.' as a body", async () => {
  const quote = "1a20de84a50e3ce0";
  const self = "daniel@boundariescoffee.com";
  const robert = "robert@lnssigns.com";
  const thread = `From: Robert Hyman <${robert}>\nTo: Daniel Keene <${self}>\nPlease proceed with the Starbucks style drawing for the monument sign. The site plan is in the thread.`;
  const state = initHarness({ query: "draft a reply to robert about the sign", connected: ["google"], todayIso: "2026-12-06" });
  const result = await runToCompletion(state, {
    tools: {
      async search(source: SourceKind) {
        if (source !== "mail") return { ok: true, hits: [] };
        return { ok: true, hits: [{ title: "Quote For Monument Sign-Little Elm", ref: `g0:${quote}`, date: "2025-11-25T16:40:00Z", from: `Robert Hyman <${robert}>`, replyTo: robert, headers: `From: Robert Hyman <${robert}>\nTo: Daniel Keene <${self}>`, accountEmail: self, snippet: "Starbucks style drawing" }] };
      },
      async read() {
        return { ok: true, title: "Quote For Monument Sign-Little Elm", date: "2025-11-25T16:40:00Z", text: thread, meta: { gmailThreadId: quote, replyToEmail: robert, accountEmail: self, subject: "Quote For Monument Sign-Little Elm" } };
      },
    },
    runNamed: async () => { throw new Error("drafts are built in the harness"); },
    model: async () => ({
      text: "",
      toolCalls: [{
        name: "email_draft",
        arguments: {
          to: robert,
          subject: "Re: Quote For Monument Sign-Little Elm",
          thread_ref: quote,
          body: "Hi Robert, Thanks for the update. Please go ahead with the Starbucks style drawing as discussed. The site plan. Best, Daniel.",
        },
      }],
    }),
  });
  const body = result.emailDraft?.body || "";
  assert.match(body, /go ahead with the Starbucks style drawing/i);
  assert.doesNotMatch(body, /as discussed/i);
  assert.doesNotMatch(body, /(?:^|[.]\s*)The site plan\./);
});

test("sign brief facts come from the site visit, not Jul 22 or a permit story", async () => {
  const state = initHarness({ query: "brief me on the monument sign", connected: ["google"], todayIso: "2026-12-06" });
  state.userName = "Daniel Keene";
  state.plan = [];
  state.evidence.push(
    {
      id: "july",
      source: "mail",
      title: "July notes",
      text: "On July 22 at 10:30 AM the Little Elm crew looked at paint colors.",
      score: 0.4,
    },
    {
      id: "city",
      source: "mail",
      title: "From Robert Hyman Regarding Monument Sign-Boundaries",
      date: "2026-12-02",
      text: "From: Robert Hyman <robert@lnssigns.com>\nTo: Chris Chessong <chessong@littleelm.gov>\nDate: Dec 2, 2026, 9:00 AM CT\nThe drawing shows the address-number criteria.",
      score: 0.95,
    },
    {
      id: "quote",
      source: "mail",
      title: "Quote For Monument Sign-Little Elm",
      text: "Date: Nov 24, 2026, 8:13 AM CT\nRobert Hyman: I'll see you tomorrow at 10:30 at Little Elm. The quote is $23,484.84 with tax, $21,695 installed.\nDaniel: Proceed. Site plan attached.",
      score: 0.8,
    },
    {
      id: "cal",
      source: "calendar",
      title: "Site visit with Robert Hyman",
      text: "2026-11-25 10:30–11:30 (10:30 AM–11:30 AM) — Site visit with Robert Hyman at Little Elm",
      score: 0.7,
    },
  );
  const live = [
    "They agreed to meet at Little Elm on November 24 at 10:30.",
    "They agreed to meet at Little Elm on Jul 22 at 10:30.",
    "Robert Hyman visited the Little Elm site on November 25.",
    "Daniel provided the site plan.",
    "Robert submitted a permit application to the city of Little Elm on December 2.",
    "Next steps: Awaiting permit approval.",
    "The next step is for the city to review and approve the permit.",
  ].join(" ");
  const result = await runToCompletion(state, {
    tools: { async search() { return { ok: true, hits: [] }; }, async read() { return { ok: true, text: "" }; } },
    runNamed: async () => { throw new Error("no tools"); },
    model: async () => ({ text: live, toolCalls: [] }),
  });
  const answer = result.text || "";
  assert.match(answer, /Nov 25/);
  assert.match(answer, /10:30 AM/);
  assert.match(answer, /sent the site plan/i);
  assert.match(answer, /\$23,484\.84/);
  assert.doesNotMatch(answer, /jul|july|november 24|visited|\bDaniel\b|permit|awaiting|approval|waiting/i);
  assert.equal((answer.match(/agreed to meet/gi) || []).length, 1);
});
