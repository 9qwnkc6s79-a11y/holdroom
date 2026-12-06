import assert from "node:assert/strict";
import test from "node:test";
import { AGENTS, withSeedAgents, type HatchAgent } from "./agents.ts";

test("a saved roster that dropped Operations still includes every seed", () => {
  const legal = AGENTS.find((agent) => agent.id === "legal") as HatchAgent;
  const custom: HatchAgent = {
    ...AGENTS[0],
    id: "front-desk",
    name: "Front desk",
    title: "Desk",
    departmentId: "front-desk",
    writeDepartmentId: "front-desk",
    pinned: false,
  };
  const merged = withSeedAgents([{ ...AGENTS[0], name: "Hatch" }, { ...legal, name: "Counsel desk" }, custom]);
  assert.deepEqual(
    merged.map((agent) => agent.id),
    ["general", "operations", "legal", "finance", "front-desk"],
  );
  assert.equal(merged.find((agent) => agent.id === "operations")?.name, "Operations");
  assert.equal(merged.find((agent) => agent.id === "legal")?.name, "Counsel desk");
  assert.equal(merged.find((agent) => agent.id === "finance")?.pinned, false);
});
