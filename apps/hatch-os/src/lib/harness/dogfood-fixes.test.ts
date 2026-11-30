import assert from "node:assert/strict";
import test from "node:test";
import { buildSettingsBlock, isSettingsUpdateStatement, settingsRecapReply, type SettingsInput } from "./user-context.ts";
import { pickRicherBody, snippetLine, gmailBody, formatCalendarHit } from "./live-sources.ts";
import { buildCorpus, verifyAnswer } from "./verify.ts";
import { advance, applyModelOutput, buildRequest, initHarness, missingOrderAnswer, recencyBonus } from "./engine.ts";
import { analyzeIntent, hasOrderRecordText, isOrderStatusAsk } from "./intent.ts";
import { diffEthics, defaultEthics } from "../ethics.ts";
import { extractGmailPayload, formatGmailThread } from "../connector-read.ts";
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
