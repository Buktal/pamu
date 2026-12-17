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
  DesktopHostRequiredNotice,
  ExitConfirmDialog,
  useLifecycleStore,
  useShellRuntime,
} from "./lifecycle";
export {
  ShellHorizontalCanvas,
  type ShellHorizontalCanvasProps,
  ShellWorkspaceBody,
  type ShellWorkspaceBodyProps,
} from "./ShellCanvasLayout";
export { ShellDialogsHost } from "./ShellDialogsHost";
export {
  type PlatformShellChrome,
  ResizableSidebarFrame,
  type ResizableSidebarFrameProps,
  resolvePlatformShellChrome,
  useNarrowViewportAutoCollapse,
} from "./ShellSidebarFrame";
export {
  type BatchDeleteTarget,
  BatchThreadDeleteDialog,
  Sidebar,
  ThreadDeleteDialog,
  ThreadSearchDialog,
} from "./sidebar";
export {
  AboutDialog,
  TitleBar,
  type TitleBarThreadChrome,
  VersionCopyButton,
  WindowControls,
} from "./titlebar";
export { useAppShellStage } from "./useAppShellStage";
