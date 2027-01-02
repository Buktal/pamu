/**
 * Public entry point for pure selection-quote prompt serialization, validation, and DOM inspection.
 */
export {
  type AppendSelectionQuoteResult,
  appendBoundedSelectionQuote,
  DIFF_COMMENT_SIDES,
  type DiffCommentQuoteMeta,
  formatPromptSelectionPreview,
  formatSideChatTabTitle,
  type PptxElementQuoteMeta,
  parsePromptSelectionQuotes,
  type SelectionQuoteItem,
  type SelectionQuotePayload,
  type SelectionQuoteSourceKind,
  selectionQuoteDedupeKey,
  serializePromptWithQuotes,
  type WebElementQuoteMeta,
} from "./quotePromptFormat";
export {
  type InspectedTextSelection,
  inspectContainerTextSelection,
} from "./selectionInspector";
