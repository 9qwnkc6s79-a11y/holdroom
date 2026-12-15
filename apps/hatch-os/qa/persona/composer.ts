import type { Page } from "@playwright/test";

/** Both QA runners select the general assistant, whose live composer is Message Hatch. */
export const QA_COMPOSER_LABEL = "Message Hatch";
export const QA_COMPOSER_SELECTOR = `textarea[aria-label="${QA_COMPOSER_LABEL}"]`;

export function qaComposer(page: Page) {
  return page.locator("form.composer").getByRole("textbox", { name: QA_COMPOSER_LABEL, exact: true });
}

export function qaSendButton(page: Page) {
  return page.locator("form.composer").getByRole("button", { name: "Send", exact: true });
}

export async function waitForQaComposer(page: Page) {
  try {
    await qaComposer(page).waitFor({ state: "visible", timeout: 30_000 });
  } catch {
    throw new Error(`QA could not find the general assistant composer (expected accessible label "${QA_COMPOSER_LABEL}"). Check the live Messenger and update the QA contract if the label changed.`);
  }
}
