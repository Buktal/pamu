/**
 * Public exports for the desktop auto-updater feature module (store, startup check hook, view-model, TitleBar pill, and modal dialog).
 */
export {
  hasUpdaterError,
  UpdaterErrorBanner,
} from "./UpdaterErrorBanner";
export {
  UpdateStatusButton,
  UpdateStatusButtonView,
} from "./UpdateStatusButton";
export {
  UpdateStatusDialog,
  UpdateStatusDialogBody,
} from "./UpdateStatusDialog";
export {
  extractUpdateDialogReleaseNotes,
  formatDownloadBytes,
  formatDownloadProgressSummary,
  formatPackagingKindLabel,
  formatReleaseDate,
  getUpdateErrorContextKey,
  isUpdateDialogLocked,
  resolveExternalDownloadUrl,
  resolveTargetUpdateVersion,
  shouldShowTitleBarUpdatePill,
} from "./updaterFormat";
export {
  createInitialUpdateState,
  type PendingUpdateInstallConfirmation,
  useUpdaterStore,
} from "./updaterStore";
export {
  type AboutUpdateStatusSummaryModel,
  type AboutUpdateViewModel,
  deriveAboutUpdateViewModel,
  deriveUpdateDialogViewModel,
  isManualDownloadOnly,
  type UpdateDialogPrimaryActionModel,
  type UpdateDialogViewModel,
} from "./updaterViewModel";
export {
  createStartupUpdateCheckScheduler,
  type StartupUpdateCheckInput,
  type StartupUpdateCheckScheduler,
  type StartupUpdateCheckSchedulerOptions,
  useStartupUpdateCheck,
} from "./useStartupUpdateCheck";
