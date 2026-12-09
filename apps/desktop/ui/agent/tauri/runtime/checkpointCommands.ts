/**
 * Workspace checkpoint command shard of the Tauri desktop adapter Runtime side.
 * Maps bounded turn/restore diff inspection, pre-flight restore conflict preview,
 * and selective file restore onto their `agent_*` Rust IPC commands through `TauriBridge`.
 */
import type {
  CheckpointDiffResult,
  CheckpointRestorePreview,
  RestoreCheckpointResult,
} from "@pamu/contracts";
import type { AgentTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Workspace checkpoint diff, restore preview, and restore execution commands. */
export type CheckpointCommands = Pick<
  AgentTransport,
  "getCheckpointDiff" | "previewCheckpointRestore" | "restoreCheckpoint"
>;

// Creates the workspace checkpoint command shard bound to `bridge`.
export function createCheckpointCommands(
  bridge: TauriBridge,
): CheckpointCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Returns a bounded unified diff (<= 8 MiB) for one turn's checkpoint or restore impact preview.
    getCheckpointDiff: (request) =>
      invoke<CheckpointDiffResult>("agent_get_checkpoint_diff", { request }),
    // Computes per-file safety and external-modification conflict classifications before checkpoint restore.
    previewCheckpointRestore: (request) =>
      invoke<CheckpointRestorePreview>("agent_preview_checkpoint_restore", {
        request,
      }),
    // Executes a transactional worktree-only checkpoint restore for the user-confirmed file selection.
    restoreCheckpoint: (request) =>
      invoke<RestoreCheckpointResult>("agent_restore_checkpoint", { request }),
  };
}
