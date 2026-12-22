/**
 * Public entry point for the workspace checkpoints UI domain.
 * Exposes the turn-end checkpoint summary card, unified `<CodeView>` turn diff dialog,
 * host-mounted restore preview & conflict dialog, interrupted-restore banner, restore dialog
 * store, workbench synchronization helper, and pure domain models.
 */
export {
  CheckpointDiffDialogBody,
  fetchTurnCheckpointDiff,
} from "./CheckpointDiffDialog";
export {
  CheckpointRestoreDialog,
  CheckpointRestoreDialogBody,
} from "./CheckpointRestoreDialog";
export type { CheckpointRestoreContext } from "./checkpointModel";
export {
  checkpointRestoreDialogStore,
  createCheckpointRestoreDialogStore,
  openCheckpointRestoreDialog,
} from "./checkpointRestoreDialogStore";

export { TurnCheckpointCard } from "./TurnCheckpointCard";
