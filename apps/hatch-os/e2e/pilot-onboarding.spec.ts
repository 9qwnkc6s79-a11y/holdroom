import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.route("**/sw.js", route => route.abort());
  await page.goto("/signin");
});

test("a failed sign-in can be retried and an existing session opens chat", async ({ page }) => {
  const signIn = page.getByRole("button", { name: "Sign in", exact: true });
  const code = page.getByLabel("Your code");
  await code.fill("HATCH-TEST");
  await page.route(/\/api\/auth\/pair$/, route => route.abort(), { times: 1 });
  await signIn.click();
  await expect(page.getByRole("alert").filter({ hasText: "Check your connection" })).toBeVisible();
  await expect(code).toHaveValue("HATCH-TEST");
  await expect(signIn).toBeEnabled();
  await signIn.click();
  await expect(page).toHaveURL(/\/chat/);
  await page.goto("/signin");
  await expect(page).toHaveURL(/\/chat/);
});

test("feedback keeps the draft on failure and excludes invite codes and console logs", async ({ page }) => {
  await page.getByLabel("Your code").fill("HATCH-TEST");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/chat/);
  await page.evaluate(() => {
    sessionStorage.setItem("hatch-console-errors", JSON.stringify(["synthetic exception"]));
    window.dispatchEvent(new Event("hatch-feedback"));
  });
  const dialog = page.getByRole("dialog", { name: "Send feedback" });
  const draft = dialog.getByRole("textbox", { name: "What happened" });
  const send = dialog.getByRole("button", { name: "Send", exact: true });
  const note = "Synthetic pilot feedback";
  await draft.fill(note);
  await dialog.getByLabel("Screenshot (optional)").setInputFiles({
    name: "oversize.png", mimeType: "image/png", buffer: Buffer.alloc(500_001),
  });
  await expect(dialog.getByRole("alert")).toContainText("under 500 KB");
  await expect(send).toBeEnabled();
  await page.route(/\/api\/feedback$/, route => route.abort(), { times: 1 });
  await send.click();
  await expect(dialog.getByRole("status")).toContainText("Your note is still here.");
  await expect(draft).toHaveValue(note);
  await expect(send).toBeEnabled();
  await page.route(/\/api\/feedback$/, route => {
    const payload = route.request().postDataJSON();
    expect(Object.keys(payload).sort()).toEqual(["page", "screenshot", "text", "ua"]);
    expect(payload.text).toBe(note);
    expect(payload.screenshot).toBe("");
    return route.fulfill({ json: { ok: true } });
  });
  await send.click();
  await expect(dialog.getByRole("status")).toHaveText("Sent. Thank you.");
  await expect(dialog).toBeHidden();
});

test("feedback stores verified attribution and discards extra private metadata", async ({ page }) => {
  await page.getByLabel("Your code").fill("HATCH-TEST");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/chat/);
  const text = `Synthetic feedback ${Date.now()}`;
  const res = await page.request.post("/api/feedback", { data: {
    text, page: "/chat?private=fixture#example", testerLabel: "untrusted",
    inviteCode: "fixture-credential", errors: ["fixture-error"],
  } });
  expect(res.ok()).toBe(true);
  const records = await page.request.get("/api/admin/feedback", {
    headers: { "x-hatch-admin": process.env.HATCH_ADMIN_CODE || "playwright-admin" },
  });
  expect(records.ok()).toBe(true);
  const { feedback } = await records.json() as { feedback: Record<string, unknown>[] };
  const entry = feedback.find(record => record.text === text);
  expect(entry).toMatchObject({ testerLabel: "Playwright", page: "/chat" });
  expect(entry).not.toHaveProperty("inviteCode");
  expect(entry).not.toHaveProperty("errors");
});
