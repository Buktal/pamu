/**
 * Public entry point for pure selection-quote prompt serialization, validation, and DOM inspection.
 */
export {
  type AppendSelectionQuoteResult,
  appendBoundedSelectionQuote,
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
