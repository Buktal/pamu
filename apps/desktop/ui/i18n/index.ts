/**
 * Public entry point for desktop renderer localization, locale resolution,
 * and localized IPC command failure formatting.
 */
export {
  extractErrorMessage,
  type FormattedCommandFailure,
  formatCommandFailureParts,
  resolveCommandFailureMessage,
} from "./errorMessage";
export {
  type AppTranslationResources,
  applyLanguagePreference,
  DOMAIN_LOCALE_BUNDLES,
  default,
  isTranslationKey,
  type ResolvedLocale,
  resolveLocale,
  type SimpleTranslateFn,
  type TranslationKey,
  type TranslationParams,
} from "./runtime";
