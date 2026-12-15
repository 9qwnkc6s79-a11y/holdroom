import assert from "node:assert/strict";
import test from "node:test";
import { advance, applyModelOutput, initHarness } from "./engine.ts";
import { calculate, renderCalculatorResults } from "./calculator.ts";

test("arithmetic respects precedence and never executes code", () => {
  assert.equal(calculate("50 * (120 - 45) - 4800"), -1050);
  assert.equal(calculate("4800/(120-45)"), 64);
  assert.equal(calculate("0.1 + 0.2"), 0.3);
  for (const invalid of ["1/0", "1 2", "2**3", "()", "(1+2", "1..2", "process.exit()", "1;1", "1".repeat(201)]) {
    assert.equal(calculate(invalid), undefined, invalid);
  }
});

test("model plans formulas, but local arithmetic directly renders exact outputs without a second model call", async () => {
  const state = initHarness({ query: "Calculate profit at 50 units", connected: [] });
  const never = async () => { throw new Error("No external tool should run"); };
  const deps = { tools: { search: never, read: never }, runNamed: never };
  const first = await advance(state, deps);
  assert.equal(first.kind, "model");
  if (first.kind !== "model") return;
  assert.match(first.request.messages[0].content, /local calculator calls/);
  applyModelOutput(state, { text: "The loss is $1,000.", toolCalls: [
    { name: "email_search", arguments: { query: "unexpected" } },
    { name: "calculate", arguments: { expression: "4800/(120-45)", label: "Break-even signs" } },
    { name: "calculate", arguments: { expression: "50*(120-45)-4800", label: "Monthly profit or loss" } },
  ] }, first.request.purpose);
  const result = await advance(state, deps);
  assert.equal(result.kind, "done");
  if (result.kind !== "done") return;
  assert.match(result.text, /64/);
  assert.match(result.text, /-1,050/);
  assert.doesNotMatch(result.text, /-1,000|\$1,000/);
  assert.equal(state.modelTurns, 1);
  assert.equal(state.usedTools, false);
});

test("an explicit arithmetic expression is calculated with no model turn", async () => {
  const state = initHarness({ query: "50*(120-45)-4800", connected: ["google"] });
  const never = async () => { throw new Error("No external tool should run"); };
  const result = await advance(state, { tools: { search: never, read: never }, runNamed: never });
  assert.equal(result.kind, "done");
  assert.equal(state.modelTurns, 0);
  assert.match(state.answer || "", /-1,050/);
});

test("calculator omits numeric claims in model labels and rejects invalid expressions", () => {
  const result = renderCalculatorResults([{ expression: "3750-4800", label: "Loss of 1000" }, { expression: "process.exit()" }]);
  assert.match(result || "", /-1,050/);
  assert.doesNotMatch(result || "", /1000|process/);
  assert.match(result || "", /couldn't verify/);
});
