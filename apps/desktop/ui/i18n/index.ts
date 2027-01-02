/**
 * Public entry point for desktop renderer localization, locale resolution,
 * and localized IPC command failure formatting.
 */
export {
  localizeCliBrokenReason,
  localizeElicitationOption,
  parseMcpConfirmationTitle,
} from "./backendCopy";
export {
  extractErrorMessage,
  formatCommandFailureParts,
  resolveCommandFailureMessage,
} from "./errorMessage";
export {
  applyLanguagePreference,
  DOMAIN_LOCALE_BUNDLES,
  default,
  isTranslationKey,
  resolveLocale,
  type SimpleTranslateFn,
  type TranslationKey,
  type TranslationParams,
} from "./runtime";
