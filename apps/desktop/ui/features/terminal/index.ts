/**
 * Public barrel for the desktop integrated terminal feature slice.
 */
export { TerminalDrawer, type TerminalDrawerProps } from "./TerminalDrawer";
export { TerminalViewport } from "./TerminalViewport";
export {
  evaluateTerminalKeyEvent,
  openTerminalWebLink,
  type TerminalKeyDecision,
} from "./terminalInputHelpers";
export {
  allocateNextTabLabel,
  clampTerminalDrawerSize,
  createTerminalStore,
  DEFAULT_TERMINAL_DRAWER_SIZE,
  type ExecutionRootTerminalState,
  formatShellDisplayName,
  getActiveTerminalCountForRoot,
  getExecutionRootTerminalState,
  MAX_TERMINAL_DRAWER_SIZE,
  MIN_TERMINAL_DRAWER_SIZE,
  type TerminalExecutionRootRef,
  type TerminalInlineNotice,
  type TerminalStoreState,
  type TerminalStoreTransport,
  useTerminalStore,
} from "./terminalStore";
export {
  observeTerminalTheme,
  readTerminalTheme,
  readTerminalTypography,
  TERMINAL_THEME_TOKEN_MAP,
} from "./terminalTheme";
export {
  TERMINAL_RESIZE_THROTTLE_MS,
  type TerminalConnectionState,
  TerminalViewportController,
} from "./terminalViewportController";
