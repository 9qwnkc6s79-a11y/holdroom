import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRunpodChatOutput, runpodApiRoot, runpodEndpointId, runpodJobTiming, runpodWaitNote } from "./runpod-jobs.ts";

describe("runpod jobs", () => {
  it("reads the endpoint id from the OpenAI base URL", () => {
    const base = "https://api.runpod.ai/v2/diqb3ykkxo0i16/openai/v1";
    assert.equal(runpodEndpointId(base), "diqb3ykkxo0i16");
    assert.equal(runpodApiRoot(base), "https://api.runpod.ai/v2/diqb3ykkxo0i16");
  });

  it("reads a chat completion and does not keep a secret stuffed into tool markup", () => {
    const parsed = parseRunpodChatOutput({
      output: {
        choices: [
          {
            message: {
              content: "Draft ready.\n<tool_call>{\"name\":\"write_draft\",\"arguments\":{\"filename\":\"memo.md\",\"text\":\"hello\"}}</tool_call>",
              tool_calls: [
                {
                  function: {
                    name: "use_vault",
                    arguments: JSON.stringify({ itemName: "Payroll", password: "super-secret-value" }),
                  },
                },
              ],
            },
          },
        ],
      },
    });
    assert.equal(parsed.toolCalls[0]?.name, "use_vault");
    assert.equal(parsed.toolCalls[0]?.arguments.itemName, "Payroll");
    assert.equal(parsed.toolCalls.some((call) => call.name === "write_draft"), true);
    assert.equal(parsed.text.includes("tool_call"), false);
  });

  it("reads the one-item array vLLM returns and drops the think preamble", () => {
    const parsed = parseRunpodChatOutput([
      {
        choices: [
          {
            message: {
              content: "We need to reply with exactly: hatch ask ok.\n</think>\n\nhatch ask ok",
              role: "assistant",
            },
          },
        ],
      },
    ]);
    assert.equal(parsed.text, "hatch ask ok");
  });
});

it("distinguishes actual worker startup, capacity, queue, and inference", () => {
  const baseline = { idle: 0, initializing: 0, ready: 0, running: 0, throttled: 0, unhealthy: 0, readyWorkers: 0, warm: false, inQueue: 1 };
  assert.equal(runpodWaitNote("IN_QUEUE", { ...baseline, initializing: 1 }, "Writing"), "Warming up the firm model…");
  assert.equal(runpodWaitNote("IN_QUEUE", { ...baseline, throttled: 1 }, "Writing"), "Waiting for available model capacity…");
  assert.equal(runpodWaitNote("IN_QUEUE", { ...baseline, running: 1, readyWorkers: 1, warm: true }, "Writing"), "Waiting in the firm model queue…");
  assert.equal(runpodWaitNote("IN_QUEUE", null, "Writing"), "Waiting in the firm model queue…");
  assert.equal(runpodWaitNote("IN_PROGRESS", null, "Writing"), "Writing");
});

it("retains safe queue and execution timing without copying other job fields", () => {
  const payload = { delayTime: 180000, executionTime: 1200, output: "PRIVATE" };
  assert.deepEqual(runpodJobTiming(payload), { queueMs: 180000, executionMs: 1200 });
  assert.deepEqual(runpodJobTiming({ delayTime: -1, executionTime: "1200" }), { queueMs: undefined, executionMs: undefined });
});
