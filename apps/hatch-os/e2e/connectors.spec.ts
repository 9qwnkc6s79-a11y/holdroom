import { expect, test, type Page } from "@playwright/test";

test.use({ serviceWorkers: "block" });

function channel(color: string) {
  const match = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!match) throw new Error(color);
  return [Number(match[1]), Number(match[2]), Number(match[3])] as const;
}

function linear(value: number) {
  const s = value / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function contrast(foreground: string, background: string) {
  const lum = (color: string) => {
    const [r, g, b] = channel(color);
    return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  };
  const lighter = Math.max(lum(foreground), lum(background));
  const darker = Math.min(lum(foreground), lum(background));
  return (lighter + 0.05) / (darker + 0.05);
}

async function openSettings(page: Page, scheme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: scheme });
  await page.addInitScript((mode) => localStorage.setItem("hatch-theme", mode), scheme);
  await page.goto("/signin");
  const got = page.getByRole("button", { name: "Got it" });
  if (await got.isVisible().catch(() => false)) await got.click();
  await page.getByRole("button", { name: /Staff preview/ }).click();
  await expect(page.getByRole("button", { name: "New assistant" })).toBeVisible();
  const banner = page.getByRole("button", { name: "Got it" });
  if (await banner.isVisible().catch(() => false)) await banner.click();
  await page.getByRole("button", { name: "Account and settings" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
}

for (const scheme of ["light", "dark"] as const) {
  test(`connect apps in ${scheme}`, async ({ page }, testInfo) => {
    await openSettings(page, scheme);
    await page.getByRole("button", { name: /Connect apps/ }).click();
    await expect(page.getByRole("heading", { name: "Connect apps" })).toBeVisible();
    const search = page.getByLabel("Search connectors");
    await expect(search).toBeVisible();
    await expect(search).toHaveValue("");
    await expect(page.getByRole("button", { name: /^Google/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Custom MCP/ })).toBeVisible();
    if (testInfo.project.name === "chromium") {
      await page.screenshot({ path: testInfo.outputPath(`hatch-connect-apps-${scheme}.png`) });
    }
    await search.fill("notion");
    await expect(page.getByRole("button", { name: /Notion/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /GitHub/ })).toHaveCount(0);
    const title = await page.locator(".set-card strong").first().evaluate((el) => getComputedStyle(el).color);
    const card = await page.locator(".set-card").first().evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(title).not.toBe(card);
  });

  test(`model and ethics in ${scheme}`, async ({ page }, testInfo) => {
    await openSettings(page, scheme);
    await Promise.all([
      page.waitForResponse(response => /\/api\/ethics(?:\?|$)/.test(response.url()) && response.request().method() === "GET" && response.ok()),
      page.getByRole("button", { name: /Model & Ethics/ }).click(),
    ]);
    await expect(page.getByRole("heading", { name: "Model & Ethics" })).toBeVisible();
    await page.getByLabel("Firm charter").fill("Cedar charter for the desk");
    await page.getByLabel("Temperature").fill("0.4");
    await page.getByRole("button", { name: "Qwen 3.8 27B" }).click();
    await expect(page.getByLabel("Firm charter")).toHaveValue("Cedar charter for the desk");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Saved.")).toBeVisible();
    const reset = page.getByRole("button", { name: "Reset defaults" });
    await reset.scrollIntoViewIfNeeded();
    const pill = await reset.evaluate((el) => {
      const style = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      let backdrop: HTMLElement | null = el as HTMLElement;
      while (backdrop && getComputedStyle(backdrop).backgroundColor === "rgba(0, 0, 0, 0)") {
        backdrop = backdrop.parentElement;
      }
      return {
        paddingLeft: parseFloat(style.paddingLeft),
        radius: parseFloat(style.borderRadius),
        color: style.color,
        background: backdrop ? getComputedStyle(backdrop).backgroundColor : "rgb(255, 255, 255)",
        height: box.height,
      };
    });
    expect(pill.paddingLeft).toBeGreaterThanOrEqual(10);
    expect(pill.height).toBeGreaterThanOrEqual(44);
    expect(pill.radius).toBeGreaterThanOrEqual(16);
    expect(contrast(pill.color, pill.background)).toBeGreaterThan(4.5);
    if (testInfo.project.name === "chromium") {
      await page.screenshot({ path: testInfo.outputPath(`hatch-model-ethics-${scheme}.png`) });
    }
    await page.reload();
    const banner = page.getByRole("button", { name: "Got it" });
    if (await banner.isVisible().catch(() => false)) await banner.click();
    await page.getByRole("button", { name: "Account and settings" }).click();
    await Promise.all([
      page.waitForResponse(response => /\/api\/ethics(?:\?|$)/.test(response.url()) && response.request().method() === "GET" && response.ok()),
      page.getByRole("button", { name: /Model & Ethics/ }).click(),
    ]);
    await expect(page.getByLabel("Firm charter")).toHaveValue(/Cedar charter/);
  });
}

test("connector forms validate and oauth routes stay healthy", async ({ page }, testInfo) => {
  await openSettings(page, "light");
  await page.getByRole("button", { name: /Connect apps/ }).click();
  await page.getByLabel("Search connectors").fill("");
  await page.getByRole("button", { name: /^Email/ }).click();
  await expect(page.getByRole("button", { name: "Back to connectors" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Google/ })).toHaveCount(0);
  const backTop = await page.getByRole("button", { name: "Back to connectors" }).evaluate((el) => el.getBoundingClientRect().top);
  const formTop = await page.getByLabel("Email provider").evaluate((el) => el.getBoundingClientRect().top);
  expect(backTop).toBeLessThan(220);
  expect(formTop).toBeLessThan(520);
  await expect(page.getByLabel("IMAP host")).toBeVisible();
  if (testInfo.project.name === "chromium") {
    await page.screenshot({ path: testInfo.outputPath("hatch-connector-setup.png") });
  }
  await page.getByRole("button", { name: "Save connection" }).click();
  const missing = await page.getByLabel("Mailbox address").evaluate((el: HTMLInputElement) => el.validity.valueMissing);
  expect(missing).toBe(true);
  await page.getByLabel("Mailbox address").fill("not-an-email");
  await page.getByLabel("Mailbox password").fill("secret-test");
  await page.getByRole("button", { name: "Save connection" }).click();
  const mismatch = await page.getByLabel("Mailbox address").evaluate((el: HTMLInputElement) => el.validity.typeMismatch);
  expect(mismatch).toBe(true);
  const rejected = await page.request.post("/api/connectors", {
    data: { kind: "email", scope: "staff", email: "ada@example.com", password: "x" },
  });
  expect(rejected.status()).toBe(400);
  for (const kind of ["google", "microsoft", "slack"]) {
    const res = await page.request.get(`/api/connectors/${kind}/start`);
    expect(res.status(), kind).toBeLessThan(500);
    const body = await res.json();
    expect(body.callbackUrl, kind).toContain(`/api/connectors/${kind}/callback`);
  }
  const saved = await page.request.put("/api/ethics", {
    data: { scope: "staff", profile: { charter: "Cedar charter for the desk", model: "qwen", temperature: 0.4, posture: "direct" } },
  });
  expect(saved.ok()).toBeTruthy();
  const chat = await page.request.post("/api/chat", {
    data: { query: "Say the word cedar.", testerCode: "staff", agent: true, departmentId: "hq-ops" },
  });
  expect(chat.status()).toBeLessThan(500);
  expect(chat.headers()["x-hatch-model"]).toBe("qwen");
  expect(chat.headers()["x-hatch-temperature"]).toBe("0.4");
});

test("Model & Ethics waits for the saved profile before enabling edits", async ({ page }) => {
  await openSettings(page, "light");
  let release: () => void = () => {};
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const path = /\/api\/ethics\/?(?:\?|$)/;
  await page.route(path, async route => {
    await delayed;
    await route.fulfill({ status: 503, json: { error: "Synthetic settings outage" } });
  });
  await page.getByRole("button", { name: /Model & Ethics/ }).click();
  await expect(page.getByRole("status").filter({ hasText: "Loading Model" })).toBeVisible();
  await expect(page.getByLabel("Firm charter")).toHaveCount(0);
  release();
  await expect(page.getByRole("alert").filter({ hasText: "Couldn’t load Model" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  await page.unroute(path);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByLabel("Firm charter")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
});
