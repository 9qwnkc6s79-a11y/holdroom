import { expect, test } from "@playwright/test";

test.use({ serviceWorkers: "block" });

test("an unavailable thread service does not block the assistant roster", async ({ page }) => {
  await page.route("**/sw.js", route => route.abort());
  let observed = false;
  let releaseHistory: () => void = () => {};
  const blocked = new Promise<void>(resolve => { releaseHistory = resolve; });
  await page.route(/\/api\/threads\/?(?:\?|$)/, async route => {
    observed = true;
    await blocked;
    await route.fulfill({ status: 503, json: { error: "Fixture thread service unavailable" } });
  });
  await page.goto("/signin");
  await page.getByRole("button", { name: /Staff preview/ }).click();
  await page.waitForURL(/\/chat/);
  // The roster and chat should work before the history request finishes.
  await page.getByRole("region",{name:"Assistants"}).getByRole("button",{name:/^Hatch/}).first().click();
  const composer = page.getByRole("textbox", { name: "Message Hatch" });
  await expect(composer).toBeVisible();
  await expect.poll(() => observed).toBe(true);
  releaseHistory();
  await expect(page.locator(".working-bar[role=alert]")).toContainText("Couldn’t sync conversation history.");
  await expect(composer).toBeVisible();
});
