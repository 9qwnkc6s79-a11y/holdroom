import test from "node:test";
import assert from "node:assert/strict";
import { advance, applyModelOutput, initHarness } from "./engine.ts";
const ask = "Please check my connected Google Calendar for tomorrow, December 16, 2026. Tell me only whether there are any events, and the number of events. Do not include event names, attendees, or private details. If the connector is not working, tell me that instead.";
const named = async () => { throw new Error("should not need a model tool"); };
test("calendar count checks the whole date window and never returns private event titles", async () => {
  const state = initHarness({ query: ask, connected: ["google"], todayIso: "2026-12-15" });
  const result = await advance(state, {
    tools: { async search(source, q) {
      assert.equal(source, "calendar");
      assert.equal(q, "");
      return { ok: true, hits: [{ title: "PRIVATE APPT", date: "2026-12-16T09:00:00", body: "2026-12-16 09:00 — PRIVATE APPT" }] };
    }, async read() { throw new Error("unneeded read"); } },
    runNamed: named,
  });
  assert.equal(result.kind, "done");
  if (result.kind === "done") {
    assert.match(result.text, /1 event/);
    assert.doesNotMatch(result.text, /PRIVATE/);
  }
});
test("calendar count on an outage never claims the calendar is empty or calls a model", async () => {
  const state = initHarness({ query: ask, connected: ["google"], todayIso: "2026-12-15" });
  const result = await advance(state, {
    tools: { async search() { return { ok: false, hits: [], timedOut: true, error: "timeout" }; }, async read() { throw new Error("unneeded read"); } },
    runNamed: named,
  });
  assert.equal(result.kind, "done");
  if (result.kind === "done") {
    assert.match(result.text, /Unable to reach Google Calendar.*timed out/);
    assert.doesNotMatch(result.text, /no events|report this outage/i);
  }
});
test("self-contained math won't use earlier sign-related records during the final rewrite", () => {
  const state = initHarness({ query: "A fictional sign shop needs advice about sourcing supplies.", connected: ["google"] });
  assert.equal(state.intent.selfContained, true);
  applyModelOutput(state, { text: "Compare quotes from several suppliers.", toolCalls: [] }, "answer");
  assert.equal(state.answer, "Compare quotes from several suppliers.");
});

test("calendar count recognizes natural variants that request only a count", async () => {
  for (const query of [
    "Please check my connected Google Calendar for tomorrow. Tell me only whether there are any events and the number. Do not include event names or attendees.",
    "Check my Google Calendar tomorrow. Tell me if there are events, and only the count.",
  ]) {
    const state = initHarness({ query, connected: ["google"], todayIso: "2026-12-15" });
    const result = await advance(state, {
      tools: { async search(source, q) {
        assert.equal(source, "calendar");
        assert.equal(q, "");
        return { ok: true, hits: [{ title: "PRIVATE APPT", body: "2026-12-16 09:00 — PRIVATE APPT" }] };
      }, async read() { throw new Error("unneeded read"); } },
      runNamed: named,
    });
    assert.equal(result.kind, "done");
    if (result.kind === "done") {
      assert.match(result.text, /1 event/);
      assert.doesNotMatch(result.text, /PRIVATE/);
    }
  }
});
