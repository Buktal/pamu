/**
 * Public entry point for application-level domain stores decoupled from `features/shell`.
 */

export {
  isBlockingModalOpen,
  type SetupTerminalRequest,
  selectIsBlockingModalOpen,
  useDialogStore,
  useFloatingOverlayScope,
  useModalScope,
  useSetupTerminalStore,
} from "./dialogStore";
export {
  countDiffCommentsByFile,
  DIFF_COMMENTS_STORAGE_KEY,
  type DiffCommentMutationFailureReason,
  filterDiffCommentsForFile,
  selectRootDiffComments,
  useDiffCommentStore,
} from "./diffCommentStore";
export {
  type ComposerRichDraft,
  type ComposerRichDraftPayload,
  hasRichDraftTokens,
  MAX_THREAD_DRAFT_BYTES,
  MAX_THREAD_DRAFTS,
  truncateDraftToUtf8ByteLimit,
  utf8ByteLength,
} from "./draft/draftBounds";
export {
  DRAFT_PERSIST_DEBOUNCE_MS,
  MAX_PENDING_COMPOSER_INSERTS,
  type ThreadDraftError,
  useDraftStore,
} from "./draft/draftStore";
export {
  captureActiveImageComposerTarget,
  useCanAppendImageToComposer,
  useImageComposerTargetStore,
} from "./imageComposerTargetStore";
export {
  type BrowserSidePaneTab,
  buildFileSidePaneTabId,
  buildSubagentDirectoryTabId,
  buildSubagentTabId,
  clampSidebarWidth,
  clampSidePaneSize,
  computeShellPaneVisibility,
  DEFAULT_SIDE_PANE_SIZE,
  DEFAULT_SIDEBAR_WIDTH,
  type DiffSidePaneTab,
  evaluateNarrowViewportCollapse,
  type FileSidePaneTab,
  isSettingsViewportCompact,
  MAX_OPEN_FILE_TABS,
  MAX_PERSISTED_COLLAPSED_WORKSPACES,
  MAX_SIDE_PANE_SIZE,
  MIN_SIDE_PANE_SIZE,
  MIN_SIDEBAR_WIDTH,
  NEW_TAB_SIDE_PANE_ID,
  type RecentClosedSidePaneTab,
  resolveMaxSidebarWidth,
  resolvePlatformShellChrome,
  resolveSettingsSidebarCompact,
  SETTINGS_COMPACT_RAIL_QUERY,
  SIDEBAR_KEYBOARD_STEP,
  type SideChatSidePaneTab,
  type SidePaneTab,
  type SubagentSidePaneTab,
  UNMATCHED_THREADS_GROUP_ID,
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
  type ThreadStageMode,
  useNavigationStore,
} from "./navigationStore";
export {
  ARCHIVED_THREADS_QUERY_KEY,
  CLI_PATH_STATUS_QUERY_KEY,
  EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY,
  LOCAL_MCP_CLIENT_PREVIEW_QUERY_PREFIX,
  LOCAL_MCP_STATE_QUERY_KEY,
  MARKETPLACE_CATALOG_QUERY_KEY,
  PROVIDER_CAPABILITIES_QUERY_KEY,
  PROVIDER_CATALOG_QUERY_PREFIX,
  PROVIDER_DESCRIPTIONS_QUERY_KEY,
  providerCatalogQueryKey,
  providerProbeQueryKey,
  resolveExistingWorkspaceId,
  SCHEDULED_TASKS_QUERY_KEY,
  THREADS_QUERY_KEY,
  usageQueryKey,
  useArchivedThreadsQuery,
  useThreadsQuery,
  useWorkspaceExtensionsQuery,
  useWorkspacesQuery,
  WORKSPACE_EXTENSIONS_QUERY_PREFIX,
  WORKSPACES_QUERY_KEY,
} from "./queries";
export {
  createSelectionQuoteId,
  followupEditQuoteScope,
  HOME_COMPOSER_SCOPE,
  homeQuoteScope,
  useSelectionQuoteStore,
} from "./selectionQuoteStore";
export {
  buildCurrentBugReportUrl,
  buildThreadBugReportContext,
  openBugReport,
} from "./settings/bugReport";
export {
  type AutoArchiveRetentionDays,
  isAutoArchiveRetentionDays,
  normalizePathInput,
} from "./settings/desktopSettingsModel";
export {
  INITIAL_HOST_INFO,
  subscribeSettingsThemeSync,
  useSettingsStore,
} from "./settings/settingsStore";
export {
  type BoundedOverrideMap,
  type BoundedRollbackSequencer,
  buildWorkspaceInstanceScopeKey,
  clampGlobalSeedPermissionMode,
  createBoundedOverrideMap,
  createBoundedRollbackSequencer,
  MAX_ROLLBACK_SEQUENCE_KEYS,
  MAX_TRACKED_PERSISTED_WORKSPACES,
  MAX_WORKSPACE_PRESET_MUTEXES,
  persistStickyWorkspaceAndProviderPresets,
  persistWorkspaceDefaultsSerialized,
  pruneBoundedOverrides,
  resolveProviderSeedExecutionSettings,
  resolveProviderSeedPermissionMode,
  resolveWorkspaceExecutionPreset,
  setBoundedOverrideEntry,
} from "./settings/workspaceExecutionPresets";
export {
  ORDERED_SETTINGS_SECTIONS,
  SETTINGS_SECTION_KEYWORDS,
} from "./settingsSectionCatalog";
export {
  countUnreadAttentionThreads,
  MAX_UNREAD_THREADS,
  resolveThreadLiveStatus,
  type ThreadLiveStatus,
  type ThreadNotificationKind,
  type ThreadUnreadOutcome,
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
export { useTraceToolbarStore } from "./trace/traceToolbarStore";
export {
  buildProviderCatalogKeyForInstance,
  prefetchProviderCatalog,
  readCachedProviderModels,
  refreshProviderCatalogForInstance,
  type UseProviderCatalogQueryResult,
  useProviderCatalogQuery,
} from "./useProviderCatalogQuery";
export {
  useProviderRuntimeQuota,
  useProviderRuntimeQuotaMap,
} from "./useProviderRuntimeQuota";
export {
  type TerminalCommandLaunchRequest,
  type TerminalExecutionRootRef,
  useWorkbenchSyncStore,
} from "./workbenchSyncStore";
