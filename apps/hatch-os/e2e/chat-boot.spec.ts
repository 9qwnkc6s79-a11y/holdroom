import { expect, test } from "@playwright/test";

test("an unavailable thread service does not block the assistant roster", async ({ page }) => {
  await page.route("**/sw.js", route => route.abort());
  await page.goto("/signin");
  await page.getByRole("button", { name: /Staff preview/ }).click();
  await page.waitForURL(/\/chat/);
  // Simulate a thread service that has not responded yet.
  let releaseHistory: () => void = () => {};
  const blocked = new Promise<void>(resolve => { releaseHistory = resolve; });
  await page.route("**/api/threads", async route => {
    await blocked;
    await route.fulfill({ status: 503, json: { error: "Fixture thread service unavailable" } });
  });
  await page.goto("/chat?agent=general");
  await expect(page.getByRole("textbox", { name: "Message Hatch" })).toBeVisible({ timeout: 10000 });
  releaseHistory();
  await expect(page.getByText("Couldn’t sync conversation history.", { exact: false })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message Hatch" })).toBeVisible();
});
