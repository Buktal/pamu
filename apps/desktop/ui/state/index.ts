/**
 * Public entry point for application-level domain stores decoupled from `features/shell`.
 */

export {
  type BugReportActionOptions,
  type BugReportHostSnapshot,
  buildCurrentBugReportUrl,
  type OpenBugReportDeps,
  openBugReport,
} from "./bugReport";
export {
  type DialogStoreState,
  isBlockingModalOpen,
  useDialogStore,
  useModalScope,
} from "./dialogStore";
export {
  type BoundedDraftState,
  type ClearedThreadSignal,
  type ComposerRichDraft,
  type ComposerRichDraftPayload,
  clearDraftTruncatedNotice,
  DRAFT_PERSIST_DEBOUNCE_MS,
  type DraftStoreState,
  type DraftTruncationResult,
  MAX_THREAD_DRAFT_BYTES,
  MAX_THREAD_DRAFTS,
  type PendingReferenceInsert,
  removeBoundedDraft,
  type ThreadDraftError,
  truncateDraftToUtf8ByteLimit,
  upsertBoundedDraft,
  useDraftStore,
  utf8ByteLength,
} from "./draftStore";
export {
  type BuiltinSidePaneTab,
  buildSubagentTabId,
  clampSidebarWidth,
  clampSidePaneSize,
  computeShellPaneVisibility,
  DEFAULT_SIDE_PANE_SIZE,
  DEFAULT_SIDEBAR_WIDTH,
  evaluateNarrowViewportCollapse,
  type LayoutStoreState,
  MAX_OPEN_SUBAGENT_TABS,
  MAX_SIDE_PANE_SIZE,
  MIN_SIDE_PANE_SIZE,
  MIN_SIDEBAR_WIDTH,
  type NarrowCollapseDecision,
  type OpenSubagentTabInput,
  type PlatformShellChrome,
  resolveMaxSidebarWidth,
  resolvePlatformShellChrome,
  type ShellPaneVisibility,
  SIDEBAR_KEYBOARD_STEP,
  SIDEBAR_MAX_WIDTH_RATIO,
  type SidePaneTab,
  type SubagentSidePaneTab,
  useLayoutStore,
  WORKSPACE_LAYOUT_CONSTRAINTS,
} from "./layoutStore";
export {
  type ExitActionOverrides,
  MAX_DISMISSED_PROVIDER_NOTICE_KEYS,
  MAX_DISMISSED_RECOVERY_IDS,
  providerNoticeDismissKey,
  useLifecycleStore,
} from "./lifecycleStore";
export {
  type MarketplaceView,
  type NavigationStoreState,
  type OpenMarketplaceOptions,
  type SettingsSection,
  type ShellView,
  type UsageSettingsTab,
  useNavigationStore,
} from "./navigationStore";
export {
  INITIAL_HOST_INFO,
  type SettingsStoreState,
  subscribeSettingsThemeSync,
  useSettingsStore,
} from "./settingsStore";
export {
  MAX_UNREAD_THREADS,
  resolveThreadLiveStatus,
  snapshotHasActiveTurn,
  type ThreadActivitySnapshotOutcome,
  type ThreadActivityStoreState,
  type ThreadLiveStatus,
  type ThreadNotificationKind,
  type ThreadUnreadOutcome,
  useThreadActivityStore,
} from "./threadActivityStore";
export {
  type OpenSearchHitParams,
  type PrimedThreadSearch,
  type ThreadNavigationStoreState,
  useThreadNavigationStore,
} from "./threadNavigationStore";
export {
  type AppToastAction,
  type AppToastData,
  type AppToastTone,
  appToast,
  appToastManager,
  getToastSnapshot,
  MAX_STARTUP_TOAST_QUEUE,
  mountToastHost,
  type NoticeErrorKey,
  TOAST_DEFAULT_TIMEOUT_MS,
  TOAST_ERROR_TIMEOUT_MS,
  TOAST_PERSISTENT_TIMEOUT_MS,
  type ToastSnapshot,
  unmountToastHost,
} from "./toast";
export {
  type CheckpointMutationSignal,
  type ExecutionRootRemovedSignal,
  type PendingComposerTextInsert,
  type TerminalCommandLaunchRequest,
  type TerminalExecutionRootRef,
  type TerminalFileOpenRequest,
  useWorkbenchSyncStore,
  type WorkbenchSyncStoreState,
} from "./workbenchSyncStore";
export {
  ARCHIVED_THREADS_QUERY_KEY,
  resolveExistingWorkspaceId,
  THREADS_QUERY_KEY,
  useArchivedThreadsQuery,
  useThreadsQuery,
  useWorkspacesQuery,
  WORKSPACES_QUERY_KEY,
} from "./workspaceQueries";
