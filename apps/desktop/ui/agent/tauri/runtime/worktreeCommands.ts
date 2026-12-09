/**
 * Managed worktree command shard of the Tauri desktop adapter Runtime side.
 * Maps Pamu-managed Git worktree reconciliation listing, start-ref discovery, creation,
 * cancellation, removal gating, pruning, branch rebuild recovery, and progress streaming
 * onto their `agent_*` Rust IPC commands and host event through the injectable `TauriBridge`.
 */
import {
  type CreateManagedWorktreeResult,
  type ManagedWorktreeListResult,
  type PruneManagedWorktreesResult,
  type RebuildThreadWorktreeResult,
  type RemoveManagedWorktreeResult,
  WORKTREE_CREATION_PROGRESS_EVENT,
  type WorktreeCreationRecord,
  type WorktreeStartRefsResult,
} from "@pamu/contracts";
import { isWorktreeCreationProgressEvent } from "../../eventGuards";
import type { AgentTransport } from "../../transport";
import {
  createBridgeInvoker,
  listenGuarded,
  type TauriBridge,
} from "../bridge";

/** Managed worktree lifecycle, reconciliation, recovery, and progress commands of the Runtime seam. */
export type WorktreeCommands = Pick<
  AgentTransport,
  | "listManagedWorktrees"
  | "listWorktreeStartRefs"
  | "createManagedWorktree"
  | "cancelWorktreeCreation"
  | "listWorktreeCreations"
  | "removeManagedWorktree"
  | "pruneManagedWorktrees"
  | "rebuildThreadWorktree"
  | "onWorktreeCreationProgress"
>;

// Creates the managed worktree command shard bound to `bridge`.
export function createWorktreeCommands(bridge: TauriBridge): WorktreeCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Lists all Pamu-managed worktrees for `workspaceId` reconciled against live Git metadata and threads.
    listManagedWorktrees: (workspaceId) =>
      invoke<ManagedWorktreeListResult>("agent_list_managed_worktrees", {
        workspaceId,
      }),
    // Lists local branches, remote-tracking branches, and current HEAD available as start refs without fetching.
    listWorktreeStartRefs: (workspaceId) =>
      invoke<WorktreeStartRefsResult>("agent_list_worktree_start_refs", {
        workspaceId,
      }),
    // Creates a new Pamu-managed worktree enforcing workspace/global limits, branch naming, and 120s timeout.
    createManagedWorktree: (request) =>
      invoke<CreateManagedWorktreeResult>("agent_create_managed_worktree", {
        request,
      }),
    // Requests cancellation of an in-flight managed worktree creation operation and rolls back partial artifacts.
    cancelWorktreeCreation: (operationId) =>
      invoke<boolean>("agent_cancel_worktree_creation", { operationId }),
    // Lists active and recently settled in-memory worktree creation records (optionally filtered by workspace).
    listWorktreeCreations: (workspaceId) =>
      invoke<WorktreeCreationRecord[]>("agent_list_worktree_creations", {
        workspaceId: workspaceId ?? null,
      }),
    // Removes a managed worktree through the synchronous removal gate while preserving its Git local branch.
    removeManagedWorktree: (request) =>
      invoke<RemoveManagedWorktreeResult>("agent_remove_managed_worktree", {
        request,
      }),
    // Prunes stale `prunable` managed worktree metadata records for `workspaceId`.
    pruneManagedWorktrees: (workspaceId) =>
      invoke<PruneManagedWorktreesResult>("agent_prune_managed_worktrees", {
        workspaceId,
      }),
    // Rebuilds a missing managed worktree for `threadId` from its preserved local branch and restores writability.
    rebuildThreadWorktree: (threadId) =>
      invoke<RebuildThreadWorktreeResult>("agent_rebuild_thread_worktree", {
        threadId,
      }),
    // Subscribes to live managed worktree creation progress and terminal outcome events from the desktop host.
    onWorktreeCreationProgress: (onEvent) =>
      listenGuarded(
        bridge,
        WORKTREE_CREATION_PROGRESS_EVENT,
        isWorktreeCreationProgressEvent,
        onEvent,
      ),
  };
}
