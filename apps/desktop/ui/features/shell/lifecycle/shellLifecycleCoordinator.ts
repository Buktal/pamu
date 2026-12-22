/**
 * Centralized cross-store lifecycle coordinator for desktop renderer state.
 * Owns all reactive store-to-store bridges that previously lived as top-level module
 * `.subscribe(...)` calls, ensuring zero import-time side effects and deterministic teardown.
 */

import { threadProjectionStore } from "@/agent/projection";
import { useUpdaterStore } from "@/features/settings/updater/updaterStore";
import {
  dispatchPendingTerminalCommand,
  useTerminalStore,
} from "@/features/terminal/terminalStore";
import { clearThreadUiState } from "@/features/threads";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import { workspaceWriteLeaseStore } from "@/features/workspace/git/writeLeaseStore";
import { syncWorkbenchAfterCheckpointMutation } from "@/features/workspace/pane/checkpointWorkbenchSync";
import {
  buildExecutionRootKey,
  normalizeWorktreePath,
} from "@/lib/executionRoot";
import {
  useDraftStore,
  useThreadActivityStore,
  useWorkbenchSyncStore,
} from "@/state";

// Pushes current updater host version and packaging kind into the workbench sync store.
function syncUpdaterHostMetadata(): void {
  const { state } = useUpdaterStore.getState();
  useWorkbenchSyncStore.getState().setHostUpdateMetadata({
    currentVersion: state.currentVersion || null,
    packagingKind: state.packagingKind,
  });
}

// Wires all cross-store desktop lifecycle subscriptions and returns a single idempotent disposer.
export function bootShellLifecycle(): () => void {
  syncUpdaterHostMetadata();
  workspaceWriteLeaseStore
    .getState()
    .syncProjections(threadProjectionStore.getState().projections);

  const disposers: Array<() => void> = [
    useUpdaterStore.subscribe((next, prev) => {
      if (
        next.state.currentVersion !== prev.state.currentVersion ||
        next.state.packagingKind !== prev.state.packagingKind
      ) {
        syncUpdaterHostMetadata();
      }
    }),

    useWorkbenchSyncStore.subscribe((state, prev) => {
      const req = state.pendingTerminalCommand;
      if (req && req !== prev.pendingTerminalCommand) {
        useWorkbenchSyncStore.getState().consumePendingTerminalCommand(req.seq);
        void dispatchPendingTerminalCommand(req);
      }

      const removed = state.lastExecutionRootRemoved;
      if (removed && removed !== prev.lastExecutionRootRemoved) {
        const terminal = useTerminalStore.getState();
        const worktreePath = normalizeWorktreePath(removed.worktreePath);
        if (worktreePath) {
          terminal.pruneExecutionRoot(
            buildExecutionRootKey(removed.workspaceId, worktreePath),
          );
        } else {
          terminal.pruneWorkspaceRoots(removed.workspaceId);
        }
      }

      const checkpoint = state.lastCheckpointMutation;
      if (checkpoint && checkpoint !== prev.lastCheckpointMutation) {
        void syncWorkbenchAfterCheckpointMutation({
          executionRoot: checkpoint.executionRoot,
          affectedPaths: checkpoint.affectedPaths,
          refreshFileTree: checkpoint.refreshFileTree,
        });
      }
    }),

    useDraftStore.subscribe((state, prev) => {
      if (
        state.lastClearedThread &&
        state.lastClearedThread !== prev.lastClearedThread
      ) {
        const { threadId } = state.lastClearedThread;
        clearThreadUiState(threadId);
        useComposerAttachmentStore
          .getState()
          .clearScope(threadId, { cancelRemote: true });
        useThreadActivityStore.getState().clearThreadActivity(threadId);
      }
    }),

    threadProjectionStore.subscribe((next, prev) => {
      if (next.projections !== prev.projections) {
        workspaceWriteLeaseStore.getState().syncProjections(next.projections);
      }
    }),
  ];

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const dispose of disposers) dispose();
  };
}
