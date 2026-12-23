/**
 * Public entry point for application-level domain stores decoupled from `features/shell`.
 */

export {
  buildCurrentBugReportUrl,
  openBugReport,
} from "./bugReport";
export { normalizePathInput } from "./desktopSettingsModel";
export {
  isBlockingModalOpen,
  useDialogStore,
  useModalScope,
} from "./dialogStore";
export {
  type ComposerRichDraftPayload,
  MAX_THREAD_DRAFT_BYTES,
  MAX_THREAD_DRAFTS,
  truncateDraftToUtf8ByteLimit,
  utf8ByteLength,
} from "./draftBounds";
export {
  DRAFT_PERSIST_DEBOUNCE_MS,
  MAX_PENDING_COMPOSER_INSERTS,
  type ThreadDraftError,
  useDraftStore,
} from "./draftStore";
export {
  buildSubagentTabId,
  clampSidebarWidth,
  clampSidePaneSize,
  computeShellPaneVisibility,
  DEFAULT_SIDE_PANE_SIZE,
  DEFAULT_SIDEBAR_WIDTH,
  evaluateNarrowViewportCollapse,
  MAX_SIDE_PANE_SIZE,
  MIN_SIDE_PANE_SIZE,
  MIN_SIDEBAR_WIDTH,
  resolveMaxSidebarWidth,
  resolvePlatformShellChrome,
  SIDEBAR_KEYBOARD_STEP,
  type SidePaneTab,
  type SubagentSidePaneTab,
  useLayoutStore,
  WORKSPACE_LAYOUT_CONSTRAINTS,
} from "./layoutStore";
export {
  MAX_DISMISSED_PROVIDER_NOTICE_KEYS,
  MAX_DISMISSED_RECOVERY_IDS,
  providerNoticeDismissKey,
  useLifecycleStore,
} from "./lifecycleStore";
export {
  type MarketplaceView,
  type PrimedThreadSearch,
  type SettingsSection,
  type ShellView,
  type UsageSettingsTab,
  useNavigationStore,
} from "./navigationStore";
export {
  ARCHIVED_THREADS_QUERY_KEY,
  archivedThreadsFilteredQueryKey,
  EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY,
  MARKETPLACE_CATALOG_QUERY_KEY,
  PROVIDER_CAPABILITIES_QUERY_KEY,
  PROVIDER_CATALOG_QUERY_PREFIX,
  PROVIDER_DESCRIPTIONS_QUERY_KEY,
  providerCatalogQueryKey,
  providerProbeQueryKey,
  THREADS_QUERY_KEY,
  usageQueryKey,
  WORKSPACE_EXTENSIONS_QUERY_PREFIX,
  WORKSPACES_QUERY_KEY,
  workspaceExtensionsQueryKey,
} from "./queryKeys";
export {
  INITIAL_HOST_INFO,
  subscribeSettingsThemeSync,
  useSettingsStore,
} from "./settingsStore";
export {
  MAX_UNREAD_THREADS,
  resolveThreadLiveStatus,
  snapshotHasActiveTurn,
  type ThreadLiveStatus,
  type ThreadNotificationKind,
  useThreadActivityStore,
} from "./threadActivityStore";
export {
  type AppToastTone,
  appToast,
  appToastManager,
  MAX_STARTUP_TOAST_QUEUE,
  mountToastHost,
  type NoticeErrorKey,
  TOAST_DEFAULT_TIMEOUT_MS,
  TOAST_ERROR_TIMEOUT_MS,
  TOAST_PERSISTENT_TIMEOUT_MS,
  unmountToastHost,
} from "./toast";
export {
  type TerminalCommandLaunchRequest,
  type TerminalExecutionRootRef,
  useWorkbenchSyncStore,
} from "./workbenchSyncStore";
export {
  resolveExistingWorkspaceId,
  useArchivedThreadsQuery,
  useThreadsQuery,
  useWorkspacesQuery,
} from "./workspaceQueries";
