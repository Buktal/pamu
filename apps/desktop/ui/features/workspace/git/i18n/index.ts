/**
 * Bilingual copy for local Git status, diff viewer, branch switching, and commit workflows.
 * Owned alongside `features/workspace/git` and assembled by `i18n/runtime.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";
import { gitEn } from "./en";
import { gitZh } from "./zh";

export const gitLocale = defineLocaleBundle({
  "zh-CN": { git: gitZh },
  "en-US": { git: gitEn },
});
