/**
 * Public entry point for the Native Session Import wizard feature:
 * shell-mounted dialog host, imperative launcher for sidebar/settings entry points,
 * and pure filtering/state primitives for unit tests.
 */

export {
  NativeSessionImportDialog,
  NativeSessionImportDialogBody,
} from "./NativeSessionImportDialog";
export { NativeSessionImportReportView } from "./NativeSessionImportReportView";
export {
  createSessionImportDialogStore,
  openNativeSessionImportDialog,
  type SessionImportDialogDeps,
  useSessionImportDialogStore,
} from "./sessionImportDialogStore";
export {
  buildBatchImportItems,
  filterEligibleImportInstances,
  filterNativeSessionCandidates,
  formatShortNativeSessionId,
  isCandidateDirectlySelectable,
  mergeNativeSessionPages,
} from "./sessionImportModel";
