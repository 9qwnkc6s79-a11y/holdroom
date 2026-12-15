import test from "node:test";
import assert from "node:assert/strict";
import { accountCacheKey } from "./account-cache.ts";

test("only an opaque server binding is permitted for account-specific local cache", () => {
  const a = "a".repeat(43), b = "b".repeat(43);
  assert.equal(accountCacheKey("hatch.agents", a), `hatch.agents.${a}`);
  assert.notEqual(accountCacheKey("hatch.agents", a), accountCacheKey("hatch.agents", b));
  assert.equal(accountCacheKey("hatch.agents"), null);
  assert.equal(accountCacheKey("hatch.agents", "FICTIONAL-INVITE"), null);
  assert.equal(accountCacheKey("hatch.agents", "bearer.token.fixture"), null);
});
