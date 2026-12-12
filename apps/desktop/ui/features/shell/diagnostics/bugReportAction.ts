/**
 * Re-exports shared GitHub Bug Report URL builders and openers from `@/state`.
 */
export {
  type BugReportActionOptions,
  type BugReportHostSnapshot,
  buildCurrentBugReportUrl,
  type OpenBugReportDeps,
  openBugReport,
} from "@/state";
