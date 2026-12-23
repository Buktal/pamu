/**
 * Narrow facade for shell runtime lifecycle, continuation barriers, exit confirmation, and host fallback notice.
 */

export { AppErrorFallback } from "./AppErrorFallback";
export { DesktopHostRequiredNotice } from "./DesktopHostRequiredNotice";
export { ExitConfirmDialog } from "./ExitConfirmDialog";
export { bootShellLifecycle } from "./shellLifecycleCoordinator";
export { useShellRuntime } from "./shellRuntime";
export { startThreadActivityCoordinator } from "./threadActivityCoordinator";
export { UncleanExitRecoveryBanner } from "./UncleanExitRecoveryBanner";
