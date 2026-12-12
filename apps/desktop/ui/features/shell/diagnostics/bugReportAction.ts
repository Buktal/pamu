/**
 * Re-exports shared GitHub Bug Report URL builders and openers from `@/lib/feedbackLinks`.
 */
export {
  type BugReportActionOptions,
  type BugReportHostSnapshot,
  buildCurrentBugReportUrl,
  type OpenBugReportDeps,
  openBugReport,
} from "@/lib/feedbackLinks";
