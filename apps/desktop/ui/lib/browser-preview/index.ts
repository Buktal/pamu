/**
 * Public entry point for pure browser preview URL heuristics, normalization, and DOM quote helpers.
 */
export {
  buildWebElementSelectionQuote,
  DEFAULT_BROWSER_URL,
  formatBrowserTabTitle,
  isHtmlWorkspacePath,
  isLocalDevelopmentBrowserUrl,
  isTauriBundleHost,
  isTauriBundleUrl,
  normalizeBrowserAddressInput,
  resolveExternalLinkOpenTarget,
} from "./browserUrlModel";
