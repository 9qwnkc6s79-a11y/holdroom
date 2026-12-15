import assert from "node:assert/strict";
import test from "node:test";
import { readInBatches } from "./beta-store.ts";

test("history reads are concurrent but bounded and preserve every result in input order", async () => {
  let active = 0;
  let peak = 0;
  const result = await readInBatches(Array.from({ length: 17 }, (_, i) => i), 6, async (i) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active -= 1;
    return i * 2;
  });
  assert.equal(peak, 6);
  assert.deepEqual(result, Array.from({ length: 17 }, (_, i) => i * 2));
});

test("a failed scoped read remains an error instead of claiming history is empty", async () => {
  await assert.rejects(readInBatches([1, 2], 2, async i => {
    if (i === 2) throw new Error("storage unavailable");
    return i;
  }), /storage unavailable/);
});
