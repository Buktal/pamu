/**
 * Narrow barrel for terminal collaboration modules: in-terminal search bar & hook,
 * wrapped-line workspace file-path link resolution, and normalized selection quoting.
 */
export {
  isValidTerminalSearchRegex,
  TerminalSearchBar,
  type TerminalSearchBarProps,
} from "./TerminalSearchBar";
export {
  activateTerminalWorkspacePathLink,
  collectLogicalWrappedLine,
  createTerminalPathValidator,
  createTerminalWorkspaceLinkProvider,
  type LogicalWrappedLine,
  MAX_TERMINAL_LINK_CACHE_ENTRIES,
  mapStringSpanToBufferCols,
  mapWrappedSpanToBufferRange,
  normalizeTerminalPathToExecutionRoot,
  type ParsedTerminalPathLink,
  parseTerminalPathCandidates,
  TERMINAL_LINK_CACHE_TTL_MS,
  type TerminalPathClickDeps,
  type ValidateTerminalPathsFn,
  type WrappedLineSegment,
} from "./terminalPathLinks";
export {
  type FormattedTerminalQuote,
  formatTerminalSelectionQuote,
  MAX_TERMINAL_QUOTE_CHARS,
  type QuoteSelectionResult,
  quoteTerminalSelectionToComposer,
} from "./terminalSelectionQuote";
export {
  isEventInsideTerminalPane,
  useTerminalSearch,
} from "./useTerminalSearch";
