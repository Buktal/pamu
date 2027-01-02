/**
 * Assembles domain-owned bilingual locale bundles and initializes i18next for the desktop renderer.
 * Augments i18next `CustomTypeOptions` so all translation keys are type-checked at compile time.
 * Mirrors the host `"system"` locale fallback rule in
 * `apps/desktop/src-tauri/src/lifecycle/window.rs::resolve_is_english_with_locale` (`zh*` -> zh-CN, else en-US).
 */

import type { LanguagePreference } from "@pamu/contracts";
import i18n, { type ParseKeys } from "i18next";
import { initReactI18next } from "react-i18next";
import { diffCommentsLocale } from "@/components/code-view/i18n";
import { documentPreviewLocale } from "@/components/document-preview/i18n";
import { markdownLocale } from "@/components/markdown/i18n";
import { extensionsLocale } from "@/features/extensions/i18n";
import { externalMcpLocale } from "@/features/extensions/mcp/i18n";
import { remoteSkillsLocale } from "@/features/extensions/skills/i18n";
import { providersLocale } from "@/features/providers/i18n";
import { marketplaceLocale } from "@/features/providers/marketplace/i18n";
import { sessionImportLocale } from "@/features/providers/session-import/i18n";
import { schedulesLocale } from "@/features/schedules/i18n";
import { settingsLocale } from "@/features/settings/i18n";
import { localMcpLocale } from "@/features/settings/local-mcp/i18n";
import { storageLocale } from "@/features/settings/storage/i18n";
import { updaterLocale } from "@/features/settings/updater/i18n";
import { shellLocale } from "@/features/shell/i18n";
import { terminalLocale } from "@/features/terminal/i18n";
import { checkpointsLocale } from "@/features/threads/checkpoints/i18n";
import { composerLocale } from "@/features/threads/composer/i18n";
import { threadsLocale } from "@/features/threads/i18n";
import { providerSwitchLocale } from "@/features/threads/provider-switch/i18n";
import { traceLocale } from "@/features/threads/trace/i18n";
import { usageLocale } from "@/features/usage/i18n";
import { browserPreviewLocale } from "@/features/workspace/browser/i18n";
import { gitLocale } from "@/features/workspace/git/i18n";
import { workspacePaneLocale } from "@/features/workspace/pane/i18n";
import { pullRequestsLocale } from "@/features/workspace/pull-requests/i18n";
import { worktreeFlowLocale } from "@/features/workspace/worktree-creation/i18n";
import { worktreeManageLocale } from "@/features/workspace/worktree-manage/i18n";
import type { LocaleShape } from "./bundle";
import { errorsLocale } from "./errors";

/** Registry of all domain-owned bilingual locale bundles, exposed for per-domain integrity tests. */
export const DOMAIN_LOCALE_BUNDLES = {
  shell: shellLocale,
  terminal: terminalLocale,
  workspacePane: workspacePaneLocale,
  browserPreview: browserPreviewLocale,
  worktreeFlow: worktreeFlowLocale,
  git: gitLocale,
  pullRequests: pullRequestsLocale,
  settings: settingsLocale,
  localMcp: localMcpLocale,
  updater: updaterLocale,
  marketplace: marketplaceLocale,
  providers: providersLocale,
  providerSwitch: providerSwitchLocale,
  threads: threadsLocale,
  trace: traceLocale,
  markdown: markdownLocale,
  diffComments: diffCommentsLocale,
  documentPreview: documentPreviewLocale,
  storage: storageLocale,
  composer: composerLocale,
  extensions: extensionsLocale,
  externalMcp: externalMcpLocale,
  remoteSkills: remoteSkillsLocale,
  worktreeManage: worktreeManageLocale,
  checkpoints: checkpointsLocale,
  sessionImport: sessionImportLocale,
  schedules: schedulesLocale,
  usage: usageLocale,
  errors: errorsLocale,
} as const;

const zhTranslation = {
  ...DOMAIN_LOCALE_BUNDLES.shell["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.terminal["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.workspacePane["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.browserPreview["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.worktreeFlow["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.git["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.pullRequests["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.settings["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.localMcp["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.updater["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.marketplace["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.providers["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.providerSwitch["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.threads["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.trace["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.markdown["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.diffComments["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.documentPreview["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.storage["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.composer["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.extensions["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.externalMcp["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.remoteSkills["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.worktreeManage["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.checkpoints["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.sessionImport["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.schedules["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.usage["zh-CN"],
  ...DOMAIN_LOCALE_BUNDLES.errors["zh-CN"],
};

const enTranslation = {
  ...DOMAIN_LOCALE_BUNDLES.shell["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.terminal["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.workspacePane["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.browserPreview["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.worktreeFlow["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.git["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.pullRequests["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.settings["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.localMcp["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.updater["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.marketplace["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.providers["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.providerSwitch["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.threads["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.trace["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.markdown["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.diffComments["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.documentPreview["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.storage["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.composer["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.extensions["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.externalMcp["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.remoteSkills["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.worktreeManage["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.checkpoints["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.sessionImport["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.schedules["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.usage["en-US"],
  ...DOMAIN_LOCALE_BUNDLES.errors["en-US"],
};

const resources = {
  "zh-CN": {
    translation: zhTranslation,
  },
  "en-US": {
    translation: enTranslation,
  },
} as const;

/** Shape of the assembled default `translation` namespace for i18next type augmentation. */
export type AppTranslationResources = LocaleShape<typeof zhTranslation>;

declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "translation";
    returnNull: false;
    resources: {
      translation: AppTranslationResources;
    };
  }
}

/** Compile-time union of every valid dotted translation key across all UI domains. */
export type TranslationKey = ParseKeys<"translation">;

/** Minimal translator callback compatible with both `useTranslation().t` and simple test stubs. */
export type SimpleTranslateFn = (key: TranslationKey) => string;

/** Optional interpolation parameters accepted by typed translation helpers. */
export type TranslationParams = Readonly<Record<string, string | number>>;

export type ResolvedLocale = keyof typeof resources;

// Checks whether a dynamic string resolves to a registered leaf translation key (excluding branch objects).
export function isTranslationKey(key: string): key is TranslationKey {
  return i18n.exists(key, { returnObjects: false });
}

// Maps the persisted language preference to a bundled i18next locale code, mirroring the Rust host fallback (`zh*` -> zh-CN, all others -> en-US).
export function resolveLocale(
  preference: LanguagePreference,
  systemLocale?: string | null,
): ResolvedLocale {
  if (preference === "zh-cn") return "zh-CN";
  if (preference === "en-us") return "en-US";
  const raw =
    systemLocale !== undefined
      ? (systemLocale ?? "")
      : typeof navigator !== "undefined"
        ? (navigator.languages?.[0] ?? navigator.language ?? "")
        : "";
  return raw.trim().toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";
}

// Applies the resolved locale to i18next and syncs the document lang attribute.
export function applyLanguagePreference(preference: LanguagePreference): void {
  const locale = resolveLocale(preference);
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale;
  }
  if (i18n.language !== locale) {
    void i18n.changeLanguage(locale);
  }
}

if (!i18n.isInitialized) {
  const initialLocale = resolveLocale("system");
  if (typeof document !== "undefined") {
    document.documentElement.lang = initialLocale;
  }
  void i18n.use(initReactI18next).init({
    resources,
    lng: initialLocale,
    fallbackLng: {
      zh: ["zh-CN"],
      en: ["en-US"],
      default: ["en-US"],
    },
    interpolation: { escapeValue: false },
  });
}

export default i18n;
