import assert from "node:assert/strict";
import test from "node:test";
import { buildSettingsBlock, isSettingsUpdateStatement, settingsRecapReply, type SettingsInput } from "./user-context.ts";
import { pickRicherBody, snippetLine, gmailBody, formatCalendarHit } from "./live-sources.ts";
import { buildCorpus, verifyAnswer } from "./verify.ts";
import { recencyBonus } from "./engine.ts";
import { analyzeIntent } from "./intent.ts";
import { diffEthics, defaultEthics } from "../ethics.ts";
import { extractGmailPayload, formatGmailThread } from "../connector-read.ts";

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
  assert.match(gmailBody(payload).text, /Invoice - North Store/);
  assert.match(extractGmailPayload(payload).body, /Invoice - North Store/);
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

test("follow-ups keep the text of files attached earlier in the thread", async () => {
  const { withAttachmentText } = await import("../thread-history.ts");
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
});
