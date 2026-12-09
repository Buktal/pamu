/**
 * Public entry point for the desktop application shell domain (title bar, notice banners,
 * sidebar navigation, home landing view, global dialogs host, lifecycle runtime, and diagnostics).
 */
export {
  type BugReportActionOptions,
  buildCurrentBugReportUrl,
  DiagnosticBundleDialog,
  openBugReport,
} from "./diagnostics";
export { HomeProviderSwitcher, HomeView } from "./home";
export {
  type ContinuationBarrierDeps,
  type ContinuationBarrierScope,
  classifyExitContinuationMode,
  DesktopHostRequiredNotice,
  ExitConfirmDialog,
  ExitPendingWorkSummary,
  registerExitSettlingReleaser,
  releaseExitSettlingLock,
  runDiscardAndContinueBarrier,
  runSaveAndContinueBarrier,
  saveAllDirtyAndFocusFailure,
  useLifecycleStore,
  useShellRuntime,
} from "./lifecycle";
export {
  ShellHorizontalCanvas,
  type ShellHorizontalCanvasProps,
  ShellWorkspaceBody,
  type ShellWorkspaceBodyProps,
} from "./ShellCanvasLayout";
export {
  ShellDialogsHost,
  type ShellDialogsHostProps,
} from "./ShellDialogsHost";
export {
  type BatchDeleteTarget,
  BatchThreadDeleteDialog,
  Sidebar,
  ThreadDeleteDialog,
  ThreadSearchDialog,
} from "./sidebar";
export {
  AboutDialog,
  ShellNoticeBanners,
  TitleBar,
  type TitleBarThreadChrome,
  VersionCopyButton,
  WindowControls,
} from "./titlebar";
export { useAppShellStage } from "./useAppShellStage";
