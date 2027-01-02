/**
 * Centralized cross-store lifecycle coordinator for desktop renderer state.
 * Owns all reactive store-to-store bridges that previously lived as top-level module
 * `.subscribe(...)` calls, ensuring zero import-time side effects and deterministic teardown.
 */

import { cancelStagedAttachment } from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import { useUpdaterStore } from "@/features/settings/updater/updaterStore";
import {
  dispatchPendingTerminalCommand,
  useTerminalStore,
} from "@/features/terminal/terminalStore";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import { useProviderSwitchStore } from "@/features/threads/provider-switch";
import {
  followupEditAttachmentScope,
  threadSubmitRegistry,
  useFollowupQueueStore,
} from "@/features/threads/submission";
import { clearThreadUiState } from "@/features/threads/threadViewMemory";
import { subscribeExecutionRootDeliverySync } from "@/features/workspace/delivery/executionRootDelivery";
import { syncWorkbenchAfterCheckpointMutation } from "@/features/workspace/pane/checkpointWorkbenchSync";
import { runWorktreeBootstrap } from "@/features/workspace/worktree-creation";
import { openManagedWorktreesDialog } from "@/features/workspace/worktree-manage/managedWorktreesDialogStore";
import {
  buildExecutionRootKey,
  normalizeWorktreePath,
} from "@/lib/executionRoot";
import {
  useDiffCommentStore,
  useDraftStore,
  useLayoutStore,
  useSelectionQuoteStore,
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

// Purges all renderer-local UI, follow-up queue, provider-switch, and staged-attachment state for a deleted or archived thread.
function cleanupClearedThread(threadId: string): void {
  clearThreadUiState(threadId);
  const editScope = followupEditAttachmentScope(threadId);
  const attachments = useComposerAttachmentStore.getState();
  const originalClaimedIds = new Set(
    useFollowupQueueStore.getState().editingByThread[threadId]
      ?.originalClaimedIds ?? [],
  );
  for (const item of attachments.scopes[editScope] ?? []) {
    if (!originalClaimedIds.has(item.stagedId)) {
      void cancelStagedAttachment(item.stagedId).catch(() => {});
    }
  }
  attachments.clearScope(threadId, { cancelRemote: true });
  attachments.clearScope(editScope, { cancelRemote: false });

  useFollowupQueueStore.getState().clearThread(threadId);
  const closedSideChatTabs = useLayoutStore
    .getState()
    .closeTabsForThread(threadId);
  const childThreadIds = new Set<string>();
  const extraQuoteScopes: string[] = [];
  for (const tab of closedSideChatTabs) {
    extraQuoteScopes.push(tab.tabId);
    if (tab.childThreadId) childThreadIds.add(tab.childThreadId);
  }
  // Also discover cached side-chat projections whose tabs were already pruned on thread switch.
  for (const [id, entry] of Object.entries(
    threadProjectionStore.getState().projections,
  )) {
    if (entry?.snapshot?.thread.sideChatParentThreadId === threadId) {
      childThreadIds.add(id);
    }
  }
  for (const childId of childThreadIds) {
    extraQuoteScopes.push(childId);
  }
  useSelectionQuoteStore
    .getState()
    .clearThreadQuoteScopes(threadId, extraQuoteScopes);
  threadSubmitRegistry.clear(threadId);
  for (const childId of childThreadIds) {
    clearThreadUiState(childId);
    useThreadActivityStore.getState().clearThreadActivity(childId);
    threadSubmitRegistry.clear(childId);
    void threadProjectionStore.getState().evictThread(childId);
  }

  useProviderSwitchStore.getState().cancelSwitch(threadId);
  useThreadActivityStore.getState().clearThreadActivity(threadId);
}

// Cleans terminal slices and persisted inline comments when a workspace or worktree disappears.
function handleExecutionRootRemoved(removed: {
  workspaceId: string;
  worktreePath: string | null;
}): void {
  const terminal = useTerminalStore.getState();
  const worktreePath = normalizeWorktreePath(removed.worktreePath);
  if (worktreePath) {
    const rootKey = buildExecutionRootKey(removed.workspaceId, worktreePath);
    terminal.pruneExecutionRoot(rootKey);
    useDiffCommentStore.getState().clearExecutionRootComments(rootKey);
    return;
  }
  terminal.pruneWorkspaceRoots(removed.workspaceId);
  useDiffCommentStore.getState().clearWorkspaceComments(removed.workspaceId);
}

// Wires all cross-store desktop lifecycle subscriptions and returns a single idempotent disposer.
export function bootShellLifecycle(): () => void {
  syncUpdaterHostMetadata();

  const initialManageWorktrees =
    useWorkbenchSyncStore.getState().pendingOpenManageWorktrees;
  if (initialManageWorktrees) {
    useWorkbenchSyncStore
      .getState()
      .consumePendingOpenManageWorktrees(initialManageWorktrees.seq);
    void openManagedWorktreesDialog(initialManageWorktrees.workspaceId);
  }

  const sideChatLeases = new Map<string, () => void>();
  const syncSideChatLeases = () => {
    const activeChildIds = new Set<string>();
    for (const tab of useLayoutStore.getState().sideChatTabs) {
      if (tab.childThreadId) activeChildIds.add(tab.childThreadId);
    }
    for (const [childId, release] of sideChatLeases) {
      if (!activeChildIds.has(childId)) {
        sideChatLeases.delete(childId);
        release();
      }
    }
    for (const childId of activeChildIds) {
      if (!sideChatLeases.has(childId)) {
        sideChatLeases.set(
          childId,
          threadProjectionStore.getState().retainThreadLease(childId),
        );
      }
    }
  };
  syncSideChatLeases();

  const disposers: Array<() => void> = [
    subscribeExecutionRootDeliverySync(),

    useLayoutStore.subscribe((next, prev) => {
      if (next.sideChatTabs !== prev.sideChatTabs) {
        syncSideChatLeases();
      }
    }),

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

      const adopt = state.pendingTerminalSessionAdoption;
      if (adopt && adopt !== prev.pendingTerminalSessionAdoption) {
        useWorkbenchSyncStore
          .getState()
          .consumePendingTerminalSessionAdoption(adopt.seq);
        useTerminalStore.getState().adoptSession(adopt.root, adopt.session, {
          openDrawer: adopt.openDrawer,
        });
      }

      const bootstrap = state.pendingWorktreeBootstrap;
      if (bootstrap && bootstrap !== prev.pendingWorktreeBootstrap) {
        useWorkbenchSyncStore
          .getState()
          .consumePendingWorktreeBootstrap(bootstrap.seq);
        void runWorktreeBootstrap({
          workspaceId: bootstrap.workspaceId,
          workspaceName: bootstrap.workspaceName,
          worktreePath: bootstrap.worktreePath,
          bootstrap: bootstrap.bootstrap,
        });
      }

      const openManage = state.pendingOpenManageWorktrees;
      if (openManage && openManage !== prev.pendingOpenManageWorktrees) {
        useWorkbenchSyncStore
          .getState()
          .consumePendingOpenManageWorktrees(openManage.seq);
        void openManagedWorktreesDialog(openManage.workspaceId);
      }

      const removed = state.lastExecutionRootRemoved;
      if (removed && removed !== prev.lastExecutionRootRemoved) {
        handleExecutionRootRemoved(removed);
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
        cleanupClearedThread(state.lastClearedThread.threadId);
      }
    }),

    threadProjectionStore
      .getState()
      .subscribeCheckpointPruned((threadId, turnId) => {
        useDiffCommentStore
          .getState()
          .clearCheckpointComments(threadId, turnId);
      }),

    threadProjectionStore.getState().subscribeThreadDeleted((threadId) => {
      useDiffCommentStore.getState().clearThreadCheckpointComments(threadId);
    }),
  ];

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const dispose of disposers) dispose();
    for (const release of sideChatLeases.values()) release();
    sideChatLeases.clear();
  };
}
