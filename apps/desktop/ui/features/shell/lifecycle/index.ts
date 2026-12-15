/**
 * Narrow facade for shell runtime lifecycle, continuation barriers, exit confirmation, and host fallback notice.
 */

export {
  type ExitActionOverrides,
  MAX_DISMISSED_RECOVERY_IDS,
  useLifecycleStore,
} from "@/state";
export { DesktopHostRequiredNotice } from "./DesktopHostRequiredNotice";
export {
  ExitConfirmDialog,
  ExitConfirmDialogBody,
  type ExitConfirmDialogBodyProps,
} from "./ExitConfirmDialog";
export {
  type RegisterGlobalShellShortcutsParams,
  registerGlobalShellShortcuts,
  subscribeHostMenuActions,
  subscribeSettingsLanguageSync,
  useShellRuntime,
} from "./shellRuntime";
export {
  startThreadActivityCoordinator,
  type ThreadActivityCoordinatorOptions,
} from "./threadActivityCoordinator";
