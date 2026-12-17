import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const apply = () => {
      document.documentElement.style.setProperty("--safe-inset-top", "59px");
      document.documentElement.style.setProperty("--safe-inset-bottom", "34px");
    };
    if (document.documentElement) apply();
    else document.addEventListener("DOMContentLoaded", apply);
  });
});

async function notch(page: import("@playwright/test").Page) {
  await page.addStyleTag({
    content: ":root { --safe-inset-top: 59px; --safe-inset-bottom: 34px; }",
  });
}

async function topOf(page: import("@playwright/test").Page, selector: string) {
  return page.locator(selector).first().evaluate((el) => Math.round(el.getBoundingClientRect().top));
}

test("headers clear a 59px status bar and Send is a filled button", async ({ page }) => {
  await page.route("**/sw.js", route => route.abort());
  await page.goto("/signin");
  await notch(page);
  await page.getByRole("button", { name: /Staff preview/ }).click();
  await expect(page).toHaveURL(/\/chat/);
  const banner = page.getByRole("button", { name: "Got it" });
  if (await banner.isVisible().catch(() => false)) await banner.click();
  await expect(page.getByRole("button", { name: "New assistant" })).toBeVisible();

  expect(await topOf(page, '[aria-label="Account and settings"]')).toBeGreaterThanOrEqual(59);

  await page.getByRole("button", { name: "New assistant" }).click();
  expect(await topOf(page, '[aria-label="New agent"] [aria-label="Close"]')).toBeGreaterThanOrEqual(59);
  await page.getByRole("button", { name: "Close" }).click();

  await page.getByRole("button", { name: "Hatch" }).first().click();
  await expect(page.getByLabel("Message Hatch")).toBeVisible();
  expect(await topOf(page, 'section.chat [aria-label="Back"]')).toBeGreaterThanOrEqual(59);

  await page.locator(".who").click();
  expect(await topOf(page, '[aria-label="Hatch details"] [aria-label="Close"]')).toBeGreaterThanOrEqual(59);
  await page.getByRole("button", { name: "Close" }).click();

  await page.evaluate(() => window.dispatchEvent(new Event("hatch-feedback")));
  const close = page.getByRole("dialog", { name: "Send feedback" }).getByRole("button", { name: "Close" });
  await expect(close).toBeVisible();
  expect(await topOf(page, '[aria-label="Send feedback"] [aria-label="Close"]')).toBeGreaterThanOrEqual(59);
  const box = await close.boundingBox();
  expect(box && box.width).toBeGreaterThanOrEqual(44);
  expect(box && box.height).toBeGreaterThanOrEqual(44);
  const delta = await close.evaluate((el) => {
    const button = el.getBoundingClientRect();
    const mark = el.querySelector("svg")?.getBoundingClientRect();
    if (!mark) return { dx: 99, dy: 99 };
    return {
      dx: Math.abs(mark.left + mark.width / 2 - (button.left + button.width / 2)),
      dy: Math.abs(mark.top + mark.height / 2 - (button.top + button.height / 2)),
    };
  });
  expect(delta.dx).toBeLessThan(1);
  expect(delta.dy).toBeLessThan(1);

  const send = page.getByRole("dialog", { name: "Send feedback" }).getByRole("button", { name: "Send" });
  const bg = await send.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(bg).toBe("rgb(107, 79, 216)");

  await page.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Account and settings" }).click();
  expect(await topOf(page, '[aria-label="Close settings"]')).toBeGreaterThanOrEqual(59);
  await page.getByRole("button", { name: /^Vault/ }).click();
  expect(await topOf(page, '[aria-label="Settings"] [aria-label="Back"]')).toBeGreaterThanOrEqual(59);
});
