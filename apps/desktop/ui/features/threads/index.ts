/**
 * External interface for the `features/threads` module.
 * Exposes `ThreadView`, `ThreadExportMenu`, fork actions, the headless turn submission pipeline,
 * and unified thread UI cleanup wired by `ShellLifecycleCoordinator`.
 */

export { ThreadExportMenu, useThreadExport } from "./export";
export {
  evaluateSidebarThreadForkAvailability,
  executeForkThread,
  type ForkAvailability,
} from "./fork";
export {
  handoffFailedHomeSubmission,
  readComposerSubmissionSnapshot,
  submitComposerTurn,
  TurnSubmitGuard,
  threadSubmitRegistry,
} from "./submission";
export { ThreadView } from "./ThreadView";
export { clearThreadUiState } from "./threadViewMemory";
export { SubagentDetailPane } from "./turn/SubagentDetailPane";
export { SubagentStatusAvatar } from "./turn/SubagentSummaryRow";
