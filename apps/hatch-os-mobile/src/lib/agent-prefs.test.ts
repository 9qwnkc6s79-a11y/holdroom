import assert from "node:assert/strict";
import test from "node:test";
import { parseAgentCache, parseAgentPrefs, presentAgents, withHidden, withName, withPin } from "./agent-prefs.ts";
import type { Agent } from "../api/types.ts";

const hatch: Agent = {
  id: "general",
  name: "Hatch",
  title: "General assistant",
  description: "Firm assistant",
  departmentId: "enterprise",
  writeDepartmentId: "hq-ops",
  pinned: true,
};

test("saved assistants survive a bad cache payload", () => {
  assert.deepEqual(parseAgentCache(null), []);
  assert.deepEqual(parseAgentCache("nope"), []);
  assert.equal(parseAgentCache(JSON.stringify([hatch, { id: 1 }]))[0]?.id, "general");
});

test("a phone pin and rename overlay the host roster", () => {
  const prefs = withName(withPin(parseAgentPrefs(null), "finance", true), "general", "Desk");
  const shown = presentAgents([{ ...hatch }, { ...hatch, id: "finance", name: "Finance", pinned: false }], prefs);
  assert.equal(shown[0]?.name, "Desk");
  assert.equal(shown[0]?.pinned, true);
  assert.equal(shown[1]?.pinned, true);
  const unpinned = presentAgents(shown, withPin(prefs, "general", false));
  assert.equal(unpinned[0]?.pinned, false);
});

test("hiding a seed is local and reversible", () => {
  const hidden = withHidden(parseAgentPrefs(null), "operations", true);
  assert.deepEqual(hidden.hidden, ["operations"]);
  assert.deepEqual(withHidden(hidden, "operations", false).hidden, []);
});