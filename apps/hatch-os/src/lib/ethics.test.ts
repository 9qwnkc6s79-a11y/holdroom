import assert from "node:assert/strict";
import test from "node:test";
import { compileEthics, defaultEthics, normalizeEthics, resolveToolLane } from "./ethics-profile.ts";

test("ethics charter is compiled into the model instructions", () => {
  const profile = normalizeEthics({
    ...defaultEthics(),
    charter: "Cedar charter for the firm",
    model: "qwen",
    temperature: 1.4,
    posture: "direct",
  });
  assert.equal(profile.temperature, 0.9);
  assert.match(compileEthics(profile), /Cedar charter for the firm/);
  assert.match(compileEthics(profile), /Qwen for drafting/);
  assert.match(compileEthics(profile, { toolTurn: true }), /Qwen for chat and tool turns/);
  assert.match(compileEthics(profile), /Direct analyst/);
});

test("a new workspace defaults to Qwen and an explicit Hermes preference remains available", () => {
  assert.equal(defaultEthics().model, "qwen");
  assert.equal(normalizeEthics(null).model, "qwen");
  assert.equal(normalizeEthics({ model: "hermes" }).model, "hermes");
});

test("default workspace uses the same Ask lane for conversational and tool turns", () => {
  assert.equal(resolveToolLane(defaultEthics().model), "ask");
  assert.equal(resolveToolLane(normalizeEthics({ model: "hermes" }).model), "agent");
  assert.equal(resolveToolLane("hermes", "ask"), "ask");
});
