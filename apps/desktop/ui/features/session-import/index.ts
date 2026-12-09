/**
 * Public entry point for the Native Session Import wizard feature:
 * shell-mounted dialog host, imperative launcher for sidebar/settings entry points,
 * and pure filtering/state primitives for unit tests.
 */

export {
  NativeSessionCandidateRow,
  type NativeSessionCandidateRowProps,
} from "./NativeSessionCandidateRow";
export {
  NativeSessionImportDialog,
  NativeSessionImportDialogBody,
  type NativeSessionImportDialogBodyProps,
} from "./NativeSessionImportDialog";
export {
  NativeSessionImportReportView,
  type NativeSessionImportReportViewProps,
} from "./NativeSessionImportReportView";
export {
  createSessionImportDialogStore,
  type OpenNativeSessionImportOptions,
  openNativeSessionImportDialog,
  type SessionImportDialogDeps,
  type SessionImportDialogState,
  useSessionImportDialogStore,
} from "./sessionImportDialogStore";
export {
  buildBatchImportItems,
  filterEligibleImportInstances,
  filterNativeSessionCandidates,
  formatShortNativeSessionId,
  getCandidateExternalLockPid,
  getOutcomeNavigableThreadId,
  getOutcomeWorkspaceId,
  hasImportedThreadsInReport,
  isCandidateDirectlySelectable,
  isCandidateExternallyLocked,
  mergeNativeSessionPages,
  resolveCandidateDisplayTitle,
  type SessionImportFilterOptions,
  type SessionImportScope,
  type SessionImportTimeRange,
} from "./sessionImportModel";
