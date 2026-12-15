import { expect, test } from "@playwright/test";
import { QA_COMPOSER_SELECTOR, qaComposer, qaSendButton, waitForQaComposer } from "../qa/persona/composer.ts";

test("persona QA reaches the live general assistant composer and sends a message", async ({ page }) => {
  await page.route("**/sw.js", route => route.abort());
  await page.goto("/signin");
  await page.getByRole("button", { name: /Staff preview/ }).click();
  await page.waitForURL(/\/chat/);
  await page.goto("/chat?agent=general");
  const got = page.getByRole("button", { name: "Got it" });
  if (await got.isVisible().catch(() => false)) await got.click();
  await waitForQaComposer(page);
  await expect(page.locator(QA_COMPOSER_SELECTOR)).toBeVisible();
  await expect(qaSendButton(page)).toHaveCount(0);
  await qaComposer(page).fill("Synthetic QA selector check");
  await expect(qaSendButton(page)).toBeVisible();
  const sent = page.waitForRequest(req => req.method() === "POST" && /\/api\/chat\/?$/.test(new URL(req.url()).pathname));
  await qaSendButton(page).click();
  expect((await sent).postDataJSON().query).toBe("Synthetic QA selector check");
});
