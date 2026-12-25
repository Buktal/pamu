/**
 * External interface for the `features/threads` module.
 * Exposes `ThreadView`, `ThreadExportMenu`, fork actions, the headless turn submission pipeline,
 * and unified thread UI cleanup wired by `ShellLifecycleCoordinator`.
 */

export { threadSubmitRegistry } from "./submission";
export { clearThreadUiState } from "./threadViewMemory";
