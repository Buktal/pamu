/**
 * Narrow barrel for terminal collaboration modules: in-terminal search bar & hook,
 * wrapped-line workspace file-path link resolution, and normalized selection quoting.
 */
export {
  isValidTerminalSearchRegex,
  TerminalSearchBar,
} from "./TerminalSearchBar";
export {
  activateTerminalWorkspacePathLink,
  collectLogicalWrappedLine,
  createTerminalPathValidator,
  createTerminalWorkspaceLinkProvider,
  MAX_TERMINAL_LINK_CACHE_ENTRIES,
  mapStringSpanToBufferCols,
  mapWrappedSpanToBufferRange,
  parseTerminalPathCandidates,
} from "./terminalPathLinks";
export {
  formatTerminalBufferTailQuote,
  formatTerminalSelectionQuote,
  MAX_TERMINAL_QUOTE_CHARS,
  quoteTerminalBufferTailToComposer,
  quoteTerminalSelectionToComposer,
  readTerminalBufferTail,
  type TerminalBufferLike,
} from "./terminalSelectionQuote";
export { useTerminalQuote } from "./useTerminalQuote";
export { useTerminalSearch } from "./useTerminalSearch";
