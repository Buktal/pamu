/**
 * Public exports for the desktop auto-updater feature module (store, view-model, TitleBar pill, and modal dialog).
 */
export { UpdaterErrorBanner } from "./UpdaterErrorBanner";
export { UpdateStatusButton } from "./UpdateStatusButton";
export { UpdateStatusDialog } from "./UpdateStatusDialog";
export {
  formatPackagingKindLabel,
  formatReleaseDate,
} from "./updaterFormat";
export { useUpdaterStore } from "./updaterStore";
export {
  type AboutUpdateStatusSummaryModel,
  type AboutUpdateViewModel,
  deriveAboutUpdateViewModel,
} from "./updaterViewModel";
