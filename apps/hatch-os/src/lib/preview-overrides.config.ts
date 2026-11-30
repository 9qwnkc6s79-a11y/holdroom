/** Preview-only overrides (see preview-overrides.ts). Keep empty on main — and on any branch that can merge. */
export const PREVIEW_OVERRIDES: Record<string, string> = {};

/** Named configs the persona QA picks per request with the x-hatch-qa-profile header (preview only). */
export const PREVIEW_PROFILES: Record<string, Record<string, string>> = {};
