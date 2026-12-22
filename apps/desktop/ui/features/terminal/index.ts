/**
 * Public barrel for the desktop integrated terminal feature slice.
 */
export { TerminalDrawer } from "./TerminalDrawer";

export {
  evaluateTerminalKeyEvent,
  openTerminalWebLink,
} from "./terminalInputHelpers";
export {
  createTerminalStore,
  getExecutionRootTerminalState,
  getVisibleTerminalPanes,
  MAX_TERMINAL_DRAWER_SIZE,
  type TerminalStoreTransport,
  useTerminalStore,
} from "./terminalStore";
export { readTerminalSearchDecorations } from "./terminalTheme";
