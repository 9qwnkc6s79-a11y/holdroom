import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "@playwright/test";
import { QA_COMPOSER_SELECTOR, qaComposer, qaSendButton, waitForQaComposer } from "../../qa/persona/composer.ts";

function fixture(visible = true) {
  const calls: unknown[] = [];
  const locator = {
    async waitFor() { if (!visible) throw new Error("not visible"); },
    getByRole(role: string, options: unknown) { calls.push([role, options]); return this; },
  };
  const page = { locator(selector: string) { calls.push(selector); return locator; } } as unknown as Page;
  return { page, calls };
}

test("persona QA locates the actual composer and scopes the accessible Send button", async () => {
  const { page, calls } = fixture();
  qaComposer(page);
  qaSendButton(page);
  await waitForQaComposer(page);
  assert.equal(QA_COMPOSER_SELECTOR, 'textarea[aria-label="Message Hatch"]');
  assert.deepEqual(calls, ["form.composer", ["textbox", { name: "Message Hatch", exact: true }], "form.composer", ["button", { name: "Send", exact: true }], "form.composer", ["textbox", { name: "Message Hatch", exact: true }]]);
});

test("persona QA fails clearly if the composer label no longer matches", async () => {
  await assert.rejects(waitForQaComposer(fixture(false).page), /expected accessible label "Message Hatch".*live Messenger/);
});
