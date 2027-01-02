/**
 * Public entry point for the controlled Markdown renderer and in-thread find-highlight utilities.
 * Keeps `components/markdown/i18n.ts` separate so `ui/i18n` aggregates copy without importing React or Streamdown.
 */
export { ShikiTokenSpans } from "./code/MarkdownCodeBlock";
export type { CodeThemeMode } from "./code/shikiHighlighter";
export { useSelectionSafeHighlight } from "./code/useSelectionSafeHighlight";
export {
  MarkdownWorkspaceContext,
  type MarkdownWorkspaceContextValue,
  openWorkspaceHtmlInBrowser,
  openWorkspaceLinkTarget,
  openWorkspaceTargetExternal,
  revealWorkspaceTargetInFileManager,
  useMarkdownWorkspaceContext,
  WorkspaceReferenceChip,
} from "./links";
export { MarkdownContent } from "./MarkdownContent";
export { invalidateWorkspaceMarkdownImages } from "./MarkdownExternalImageCard";
export {
  type ActiveMarkdownFindTarget,
  applyMarkdownFindHighlights,
  clearMarkdownFindHighlights,
  computeTextRunMatchRanges,
  findCaseInsensitiveSpans,
  findNormalizedSpans,
  normalizeSearchNeedle,
} from "./markdownFindHighlight";
