/**
 * Public entry point for application-level domain stores decoupled from `features/shell`.
 */

export {
  type DialogStoreState,
  isBlockingModalOpen,
  registerModalPredicate,
  useDialogStore,
  useModalScope,
} from "./dialogStore";
export {
  type BoundedDraftState,
  type ComposerRichDraft,
  clearDraftTruncatedNotice,
  type DraftStoreState,
  type DraftTruncationResult,
  MAX_THREAD_DRAFT_BYTES,
  MAX_THREAD_DRAFTS,
  registerThreadEphemeralCleaner,
  removeBoundedDraft,
  truncateDraftToUtf8ByteLimit,
  upsertBoundedDraft,
  useDraftStore,
  utf8ByteLength,
} from "./draftStore";
export {
  clampSidePaneSize,
  computeShellPaneVisibility,
  DEFAULT_SIDE_PANE_SIZE,
  type LayoutStoreState,
  MAX_SIDE_PANE_SIZE,
  MIN_SIDE_PANE_SIZE,
  type ShellPaneVisibility,
  type SidePaneTab,
  useLayoutStore,
  WORKSPACE_LAYOUT_CONSTRAINTS,
} from "./layoutStore";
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
  NOTICE_AUTO_DISMISS_MS,
  type NoticeErrorFormatter,
  type NoticeErrorKey,
  type NoticeStoreState,
  registerNoticeErrorFormatter,
  useNoticeStore,
} from "./noticeStore";
export {
  INITIAL_HOST_INFO,
  type SettingsStoreState,
  subscribeSettingsThemeSync,
  useSettingsStore,
} from "./settingsStore";
export {
  type OpenSearchHitParams,
  type PrimedThreadSearch,
  type ThreadNavigationStoreState,
  useThreadNavigationStore,
} from "./threadNavigationStore";
