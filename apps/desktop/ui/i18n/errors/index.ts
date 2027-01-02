/**
 * Bilingual copy for cross-cutting command failures and structured IPC error codes.
 * Shared across UI features and assembled by `i18n/index.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";
import { errorsEn } from "./en";
import { errorsZh } from "./zh";

export const errorsLocale = defineLocaleBundle({
  "zh-CN": errorsZh,
  "en-US": errorsEn,
});
