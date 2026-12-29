/**
 * Public entry point for the workspace checkpoints UI domain.
 * Exposes the turn-end checkpoint summary card, unified `<CodeView>` right-pane turn diff viewer,
 * host-mounted restore preview & conflict dialog, restore dialog store, and pure domain models.
 */
export {
  CheckpointDiffPane,
  CheckpointDiffPaneBody,
  fetchTurnCheckpointDiff,
} from "./CheckpointDiffPane";
export { CheckpointRestoreDialogBody } from "./CheckpointRestoreDialog";
export type { CheckpointRestoreContext } from "./checkpointModel";
export {
  checkpointRestoreDialogStore,
  createCheckpointRestoreDialogStore,
  openCheckpointRestoreDialog,
} from "./checkpointRestoreDialogStore";

export { TurnCheckpointCard } from "./TurnCheckpointCard";
