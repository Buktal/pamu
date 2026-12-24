/**
 * Public entry point for the unified `@pierre/diffs` `<CodeView>` component, worker pool provider,
 * and shared curated Shiki language/theme catalogs.
 */
export { CodeView } from "./CodeView";
export { DiffWorkerPoolProvider } from "./DiffWorkerPoolProvider";
export {
  CURATED_SHIKI_LANGUAGE_IDS,
  CURATED_SHIKI_LANGUAGES,
  type CuratedLanguageId,
  type CuratedThemeName,
  isCuratedLanguageId,
  SHARED_CODE_THEMES,
  SHIKI_LANGUAGE_ALIASES,
} from "./shikiCatalog";
export {
  bundledLanguages,
  bundledThemes,
  SHIKI_THEME_LOADERS,
} from "./shikiSubset";
