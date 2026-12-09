/**
 * Public entry point for the controlled Markdown renderer and in-thread find-highlight utilities.
 * Keeps `components/markdown/i18n.ts` separate so `ui/i18n` aggregates copy without importing React or Streamdown.
 */
export {
  MarkdownContent,
  type MarkdownContentProps,
} from "./MarkdownContent";
export {
  type ActiveMarkdownFindTarget,
  applyMarkdownFindHighlights,
  clearMarkdownFindHighlights,
  computeTextRunMatchRanges,
  findCaseInsensitiveSpans,
  type MarkdownHighlightResult,
  type MarkdownSourceMatchContext,
  normalizeSearchNeedle,
  type TextMatchSpan,
  type TextRunMatchRange,
} from "./markdownFindHighlight";
