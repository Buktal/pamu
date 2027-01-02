/**
 * Bilingual copy for the desktop shell, titlebar, sidebar, home workbench, dialogs, and exit flow.
 * Owned alongside `features/shell` and assembled by `i18n/index.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";
import { shellEn } from "./en";
import { shellZh } from "./zh";

export const shellLocale = defineLocaleBundle({
  "zh-CN": shellZh,
  "en-US": shellEn,
});
