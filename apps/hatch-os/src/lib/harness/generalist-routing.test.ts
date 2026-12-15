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
