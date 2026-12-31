/**
 * Public facade for right side-pane dynamic tab state helpers and types consumed by `layoutStore.ts`.
 */
export {
  buildFileSidePaneTabId,
  type FullViewSurface,
  MAX_OPEN_FILE_TABS,
  NEW_TAB_SIDE_PANE_ID,
} from "./recent";
export {
  type BrowserSidePaneTab,
  buildSubagentDirectoryTabId,
  buildSubagentTabId,
  createDynamicSidePaneTabActions,
  type DiffSidePaneTab,
  type FileSidePaneTab,
  type OpenBrowserTabInput,
  type OpenDiffTabInput,
  type OpenFileTabInput,
  type OpenSideChatTabInput,
  type OpenSubagentTabInput,
  type RecentClosedSidePaneTab,
  type SideChatSidePaneTab,
  type SubagentSidePaneTab,
} from "./tabs";
