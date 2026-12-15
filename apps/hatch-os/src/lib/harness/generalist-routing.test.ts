import assert from "node:assert/strict";
import test from "node:test";
import { analyzeIntent } from "./intent.ts";
import { initHarness, advance } from "./engine.ts";

const connected = new Set(["google"]);
const printShop = "Help me think this through. A fictional print shop has $4,800 in monthly fixed costs, sells signs for $120 each, and spends $45 making each sign. How many signs must it sell to break even, and what would you do if demand is only 50 signs a month?";

test("a fictional business scenario cannot silently search connected records", async () => {
  const intent = analyzeIntent(printShop, { connected });
  assert.equal(intent.kind, "chat");
  assert.equal(intent.needsTools, false);
  assert.deepEqual(intent.sources, []);
  assert.deepEqual(intent.queries, []);
  const state = initHarness({ query: printShop, connected: ["google"] });
  const step = await advance(state, {
    runNamed: async () => { throw new Error("fictional scenario must not call tools"); },
    tools: { search: async () => { throw new Error("fictional scenario must not search"); }, read: async () => { throw new Error("fictional scenario must not read"); } },
  });
  assert.equal(step.kind, "model");
  assert.equal(state.usedTools, false);
});

test("a correction explicitly limiting the answer to supplied fictional figures stays chat", () => {
  const intent = analyzeIntent("No, just stick to the fictional numbers I gave you. Show the arithmetic for the profit or loss at 50 units.", {
    connected, history: [{ role: "user", text: printShop }],
  });
  assert.equal(intent.kind, "chat");
  assert.equal(intent.needsTools, false);
});

test("genuine lookup requests still use connectors, even when the filename is hypothetical", () => {
  assert.equal(analyzeIntent("Find the hypothetical cost scenario in my Drive", { connected }).needsTools, true);
  assert.equal(analyzeIntent("What did the vendor say about our print shop lease?", { connected }).needsTools, true);
  assert.equal(analyzeIntent("Can you search Gmail for the fictional print shop worksheet?", { connected }).needsTools, true);
});

test("general requests without a work signal no longer default to searching", () => {
  for (const query of ["Help me think through the pros and cons of learning German", "Give me ideas for a family vacation to Japan"]) {
    assert.equal(analyzeIntent(query, { connected }).needsTools, false, query);
  }
});

test("briefs derive the meeting person and location from evidence, not a fixed customer example", async () => {
  const state = initHarness({ query: "status of the monument sign at Meadow Park", connected: ["google"], todayIso: "2026-12-15" });
  state.plan = [];
  state.evidence.push({
    id: "example-calendar", source: "calendar", title: "Site visit",
    text: "2026-12-16 10:30 AM — Site visit with Avery Lane at Meadow Park", score: 0.95,
  });
  const first = await advance(state, {
    tools: { search: async () => ({ ok: true, hits: [] }), read: async () => ({ ok: false, text: "" }) },
    runNamed: async () => ({ ok: false, text: "" }),
  });
  assert.equal(first.kind, "model");
  if (first.kind === "model") {
    const { applyModelOutput } = await import("./engine.ts");
    applyModelOutput(state, { text: "Here is the status of the sign.", toolCalls: [] }, first.request.purpose);
    assert.match(state.answer || "", /Avery Lane at Meadow Park/);
  }
});

test("fictional conversational revisions stay with the scenario instead of searching firm records", () => {
  const first = "Imagine a fictional team lead who is good with clients but misses deadlines. Help me handle a one-on-one and give me an opening line.";
  const edit = "Make that opening line less corporate and more candid. I want to keep a good relationship with them, but be clear that deadlines cannot keep slipping.";
  const history = [{ role: "user", text: first }, { role: "assistant", text: "Try opening with the impact of recent delays." }];
  assert.equal(analyzeIntent(edit, { connected, history }).needsTools, false);
  assert.equal(analyzeIntent("Make that line shorter.", { connected, history: [...history, { role: "user", text: edit }] }).needsTools, false);
  assert.equal(analyzeIntent("And search my Gmail for the actual missed deadline.", { connected, history }).needsTools, true);
  assert.equal(analyzeIntent("Do not search my email; just explain how to approach a missed deadline.", { connected }).needsTools, false);
});

test("explicit connector questions preserve the requested answer rather than forcing a project brief", async () => {
  const { applyModelOutput } = await import("./engine.ts");
  const state = initHarness({ query: "Using Gmail, what was the quoted total for the monument sign including tax? Give me only the amount and date.", connected: ["google"], todayIso: "2026-12-15" });
  state.plan = [];
  state.usedTools = true;
  state.evidence.push({ id: "fictional-quote", source: "mail", title: "Monument sign quote", text: "Date: December 10, 2026\nThe quoted total including tax is $1,234.56.", score: 0.95 });
  const first = await advance(state, { tools: { search: async () => ({ ok: true, hits: [] }), read: async () => ({ ok: false, text: "" }) }, runNamed: async () => ({ ok: false, text: "" }) });
  assert.equal(first.kind, "model");
  if (first.kind === "model") {
    applyModelOutput(state, { text: "$1,234.56 — December 10, 2026.", toolCalls: [] }, first.request.purpose);
    assert.match(state.answer || "", /\$1,234\.56/);
    assert.doesNotMatch(state.answer || "", /here is where|stands|site plan/i);
    assert.equal(state.briefDebug, undefined);
  }
});

test("an unrelated site visit is not automatically a monument-sign brief", async () => {
  const { applyModelOutput } = await import("./engine.ts");
  const state = initHarness({ query: "What's the latest on the site visit for the fictional warehouse?", connected: ["google"] });
  state.plan = [];
  state.usedTools = true;
  state.evidence.push({ id: "fictional-warehouse", source: "mail", title: "Warehouse site visit", text: "The site visit was postponed due to rain.", score: 0.95 });
  const first = await advance(state, { tools: { search: async () => ({ ok: true, hits: [] }), read: async () => ({ ok: false, text: "" }) }, runNamed: async () => ({ ok: false, text: "" }) });
  assert.equal(first.kind, "model");
  if (first.kind === "model") {
    applyModelOutput(state, { text: "The warehouse visit was postponed due to rain.", toolCalls: [] }, first.request.purpose);
    assert.match(state.answer || "", /postponed due to rain/);
    assert.doesNotMatch(state.answer || "", /monument sign/);
  }
});
