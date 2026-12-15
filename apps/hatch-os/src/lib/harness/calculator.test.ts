import assert from "node:assert/strict";
import test from "node:test";
import { advance, applyModelOutput, initHarness } from "./engine.ts";
import { calculate } from "./calculator.ts";

test("arithmetic respects precedence and never executes code", () => {
  assert.equal(calculate("50 * (120 - 45) - 4800"), -1050);
  assert.equal(calculate("4800/(120-45)"), 64);
  assert.equal(calculate("0.1 + 0.2"), 0.3);
  for (const invalid of ["1/0", "1 2", "2**3", "()", "(1+2", "1..2", "process.exit()", "1;1", "1".repeat(201)]) {
    assert.equal(calculate(invalid), undefined, invalid);
  }
});

test("calculator chat has a local-only tool round and then writes from results", async () => {
  const state = initHarness({ query: "Calculate profit at 50 units", connected: [] });
  const never = async () => { throw new Error("No external tool should run"); };
  const deps = { tools: { search: never, read: never }, runNamed: never };
  const first = await advance(state, deps);
  assert.equal(first.kind, "model");
  if (first.kind !== "model") return;
  assert.match(first.request.messages[0].content, /local calculator/);
  applyModelOutput(state, { text: "", toolCalls: [
    { name: "email_search", arguments: { query: "unexpected" } },
    { name: "calculate", arguments: { expression: "50*(120-45)-4800" } },
  ] }, first.request.purpose);
  assert.deepEqual(state.pendingCalls.map((c) => c.name), ["calculate"]);
  const second = await advance(state, deps);
  assert.equal(second.kind, "model");
  if (second.kind !== "model") return;
  assert.equal(second.request.lane, "ask");
  assert.equal(second.request.protocol, "none");
  assert.match(second.request.messages.at(-1)!.content, /-1050/);
  assert.equal(state.usedTools, false);
});
