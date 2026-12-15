import { expect, test } from "@playwright/test";

test("composer, live progress and citation chips reflect the actual chat state", async ({ page }) => {
  await page.route("**/sw.js", route => route.abort());
  await page.goto("/signin");
  await page.getByRole("button", { name: /Staff preview/ }).click();
  await page.waitForURL(/\/chat/);
  await page.goto("/chat?agent=general");
  const got = page.getByRole("button", { name: "Got it" });
  if (await got.isVisible().catch(() => false)) await got.click();
  const composer = page.getByRole("textbox", { name: "Message Hatch", exact: true });
  await expect(composer).toBeVisible();
  await expect(page.getByRole("button", { name: "Dictate", exact: true })).toBeVisible();
  await composer.fill("Synthetic budget QA fixture");
  await expect(page.getByRole("button", { name: "Dictate", exact: true })).toHaveCount(0);
  await page.route(/\/api\/chat\/?$/, route => route.fulfill({ json: { phase: "wait", state: { fixture: true }, status: "Searching sample documents" } }));
  let steps = 0;
  await page.route(/\/api\/chat\/step\/?$/, async route => {
    if (++steps === 1) return route.fulfill({ json: { phase: "wait", state: { fixture: true }, status: "Reading sample budget" } });
    return route.fulfill({ json: { phase: "done", text: "The [Sample budget](https://example.invalid/budget) is ready.", sources: [
      { file: "Sample budget", room: "Files", url: "https://example.invalid/budget", snippet: "Synthetic document." },
      { file: "Unrelated furniture receipt", room: "Files", url: "https://example.invalid/unrelated", snippet: "Synthetic receipt." },
    ] } });
  });
  await page.locator("form.composer").getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Reading sample budget");
  await expect(page.locator(".bubble.agent").last()).toContainText("Sample budget");
  await expect(page.locator(".source-pills").getByRole("link", { name: /Sample budget/ })).toBeVisible();
  await expect(page.locator(".source-pills").getByRole("link", { name: /Unrelated furniture/ })).toHaveCount(0);
});
