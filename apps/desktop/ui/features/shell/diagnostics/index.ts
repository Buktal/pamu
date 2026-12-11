/**
 * Narrow facade for offline redacted diagnostic bundle export and GitHub bug-report links.
 */
export {
  type BugReportActionOptions,
  type BugReportHostSnapshot,
  buildCurrentBugReportUrl,
  type OpenBugReportDeps,
  openBugReport,
} from "./bugReportAction";
export {
  DIAGNOSTIC_EXCLUDED_STORES,
  DIAGNOSTIC_INCLUDED_FILES,
  DiagnosticBundleDialog,
  DiagnosticBundleDialogBody,
} from "./DiagnosticBundleDialog";
export {
  createDiagnosticBundleController,
  createInitialDiagnosticBundleState,
  type DiagnosticBundleControllerDeps,
  type DiagnosticBundleDialogState,
  type DiagnosticBundleExportPhase,
} from "./diagnosticBundleModel";
export {
  BUG_REPORT_AREAS,
  type BugReportArea,
  type BugReportUrlOptions,
  buildBugReportUrl,
  formatFeedbackEnvironment,
  PAMU_BUG_REPORT_BASE_URL,
  PAMU_DISCUSSIONS_IDEAS_URL,
  PAMU_INSTALL_GUIDE_URL,
  PAMU_PRIVACY_DOC_URL,
  PAMU_THIRD_PARTY_NOTICES_URL,
} from "./feedbackLinks";
