/**
 * Public exports for the desktop auto-updater feature module (store, view-model, TitleBar pill, and modal dialog).
 */
export { hasUpdaterError, UpdaterErrorBanner } from "./UpdaterErrorBanner";
export {
  formatPackagingKindLabel,
  formatReleaseDate,
  getUpdateErrorContextKey,
  resolveTargetUpdateVersion,
} from "./updaterFormat";
export { useUpdaterStore } from "./updaterStore";
export {
  type AboutUpdateStatusSummaryModel,
  type AboutUpdateViewModel,
  deriveAboutUpdateViewModel,
} from "./updaterViewModel";
