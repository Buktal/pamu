/**
 * Narrow facade for shell runtime lifecycle, continuation barriers, exit confirmation, and host fallback notice.
 */
export { DesktopHostRequiredNotice } from "./DesktopHostRequiredNotice";
export {
  ExitConfirmDialog,
  ExitConfirmDialogBody,
  type ExitConfirmDialogBodyProps,
} from "./ExitConfirmDialog";
export { ExitPendingWorkSummary } from "./ExitPendingWorkSummary";
export {
  type ExitActionOverrides,
  MAX_DISMISSED_RECOVERY_IDS,
  useLifecycleStore,
} from "./lifecycleStore";
export {
  type RegisterGlobalShellShortcutsParams,
  registerGlobalShellShortcuts,
  registerShellModalPredicates,
  subscribeHostMenuActions,
  subscribeSettingsLanguageSync,
  useShellRuntime,
} from "./shellRuntime";
