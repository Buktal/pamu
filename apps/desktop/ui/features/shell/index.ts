/**
 * Public entry point for the desktop application shell domain (title bar, notice banners,
 * sidebar navigation, home landing view, global dialogs host, lifecycle runtime, and diagnostics).
 */

export { resolvePlatformShellChrome } from "@/state";

export { HomeView } from "./home";
export {
  AppErrorFallback,
  DesktopHostRequiredNotice,
  UncleanExitRecoveryBanner,
} from "./lifecycle";
export {
  ShellHorizontalCanvas,
  ShellWorkspaceBody,
} from "./ShellCanvasLayout";
export { ShellDialogsHost } from "./ShellDialogsHost";
export { ResizableSidebarFrame } from "./ShellSidebarFrame";
export { Sidebar } from "./sidebar";
export {
  TitleBar,
  type TitleBarThreadChrome,
} from "./titlebar";
export { useAppShellStage } from "./useAppShellStage";
