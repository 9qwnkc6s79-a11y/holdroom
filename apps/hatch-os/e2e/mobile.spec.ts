import { expect, test } from "@playwright/test";

test("invite code signs in", async ({ page }) => {
  await page.goto("/signin");
  await page.getByLabel("Your code").fill("HATCH-TEST");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("button", { name: "New assistant" })).toBeVisible();
});

test("create an agent, keep a chat across reload, and open settings", async ({ page }) => {
  test.setTimeout(90_000);
  await page.route("**/sw.js", route => route.abort());
  await page.goto("/signin");
  await page.getByRole("button", { name: /Staff preview/ }).click();
  await expect(page).toHaveURL(/\/chat/);
  const banner = page.getByRole("button", { name: "Got it" });
  if (await banner.isVisible().catch(() => false)) await banner.click();
  await page.getByRole("button", { name: "New assistant" }).click();
  await page.getByLabel("Name").fill("QA Desk");
  await page.getByLabel("Description").fill("Notes for the pass");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByLabel("Message QA Desk")).toBeVisible();

  const composer = page.getByLabel("Message QA Desk");
  await composer.fill("Hello from the phone");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Hello from the phone")).toBeVisible();
  await expect(page.locator(".bubble.agent").last()).not.toHaveText("");

  await composer.fill("Second note");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Second note")).toBeVisible();

  await page.reload();
  await expect(page.getByText("Hello from the phone")).toBeVisible();
  await expect(page.getByText("Second note")).toBeVisible();

  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^Vault/ }).click();
  await expect(page.getByRole("heading", { name: "Vault" })).toBeVisible();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: /^Permissions/ }).click();
  await expect(page.getByRole("heading", { name: "Permissions" })).toBeVisible();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Close settings" }).click();
  await expect(page.getByRole("button", { name: "New assistant" })).toBeVisible();
  await expect(page.getByText("QA Desk").first()).toBeVisible();
});
