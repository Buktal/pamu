/**
 * Store action helpers for inline local worktree merge-back and bulk cleanup inside
 * `ManagedWorktreesDialog`, kept separate from `managedWorktreesDialogStore.ts` to keep
 * store modules concise and well-structured.
 */

import type {
  BulkCleanupManagedWorktreesResult,
  ManagedWorktreeInfo,
  MergeBackManagedWorktreeResult,
  WorktreeMergeStrategy,
  WorktreeRemovalBlocker,
} from "@pamu/contracts";
import type { StoreApi } from "zustand";
import {
  bulkCleanupManagedWorktrees,
  listWorktreeStartRefs,
  mergeBackManagedWorktree,
} from "@/agent/client";
import {
  buildWorktreeMergeConflictPrompt,
  dispatchGitConflictPromptToActiveThread,
} from "@/features/workspace/delivery/gitConflictAgentActions";
import i18n, { extractErrorMessage } from "@/i18n";
import { appToast } from "@/state";
import type { ManagedWorktreesDialogState } from "./managedWorktreesDialogStore";
import {
  resolveMergeTargetOptions,
  worktreeBranchRetentionReasonKey,
} from "./worktreeManageModel";

export interface MergeBackPanelState {
  worktreePath: string;
  sourceBranch: string;
  targetBranch: string;
  targetOptions: string[];
  loadingTargets: boolean;
  strategy: WorktreeMergeStrategy;
  removeAfterMerge: boolean;
  errorMessage: string | null;
  conflictFiles: string[];
  blockers: WorktreeRemovalBlocker[];
}

export interface BulkCleanupConfirmState {
  deleteMergedBranches: boolean;
  errorMessage: string | null;
}

export interface WorktreeMutationCallbacks {
  notifyRemoved: (workspaceId: string, worktreePath: string) => void;
  invalidateQueries: () => Promise<void>;
  syncActiveThread: (
    workspaceId: string,
    worktreePath: string,
  ) => Promise<void>;
}

// Formats a localized user-facing error message for a rejected or failed merge-back result.
export function formatMergeBackErrorMessage(
  result: MergeBackManagedWorktreeResult,
): string {
  switch (result.status) {
    case "main_checkout_dirty":
      return String(i18n.t("worktreeManage.mergeBack.errorMainCheckoutDirty"));
    case "worktree_dirty":
      return String(i18n.t("worktreeManage.mergeBack.errorWorktreeDirty"));
    case "fast_forward_not_possible":
      return String(
        i18n.t("worktreeManage.mergeBack.errorFastForwardNotPossible"),
      );
    case "conflicts":
      return String(i18n.t("worktreeManage.mergeBack.errorConflicts"));
    case "blocked":
      return String(i18n.t("worktreeManage.mergeBack.errorBlocked"));
    case "invalid_target":
      return (
        result.errorMessage ??
        String(i18n.t("worktreeManage.mergeBack.errorInvalidTarget"))
      );
    default:
      return (
        result.errorMessage ??
        String(i18n.t("worktreeManage.mergeBack.errorFailed"))
      );
  }
}

// Opens the inline merge-back panel for one worktree and lazily loads local branch targets.
export async function executeOpenMergeBack(
  get: () => ManagedWorktreesDialogState,
  set: StoreApi<ManagedWorktreesDialogState>["setState"],
  worktree: ManagedWorktreeInfo,
  getSessionGen: () => number,
): Promise<void> {
  const state = get();
  if (
    !state.workspaceId ||
    !worktree.branch ||
    state.removing ||
    state.merging ||
    state.bulkCleaning
  ) {
    return;
  }

  const expectedSessionGen = getSessionGen();
  const workspaceId = state.workspaceId;
  const sourceBranch = worktree.branch;
  set({
    mergeBackPanel: {
      worktreePath: worktree.path,
      sourceBranch,
      targetBranch: "",
      targetOptions: [],
      loadingTargets: true,
      strategy: "fast_forward",
      removeAfterMerge: false,
      errorMessage: null,
      conflictFiles: [],
      blockers: [],
    },
  });

  try {
    const startRefs = await listWorktreeStartRefs(workspaceId);
    if (getSessionGen() !== expectedSessionGen) return;
    const { options, defaultTarget } = resolveMergeTargetOptions(
      startRefs,
      sourceBranch,
    );
    set((prev) => {
      if (prev.mergeBackPanel?.worktreePath !== worktree.path) return prev;
      return {
        mergeBackPanel: {
          ...prev.mergeBackPanel,
          targetOptions: options,
          targetBranch: prev.mergeBackPanel.targetBranch || defaultTarget,
          loadingTargets: false,
        },
      };
    });
  } catch (error) {
    if (getSessionGen() !== expectedSessionGen) return;
    set((prev) => {
      if (prev.mergeBackPanel?.worktreePath !== worktree.path) return prev;
      return {
        mergeBackPanel: {
          ...prev.mergeBackPanel,
          loadingTargets: false,
          errorMessage:
            extractErrorMessage(error) ??
            String(i18n.t("worktreeManage.mergeBack.errorFailed")),
        },
      };
    });
  }
}

// Emits localized toasts summarizing a completed merge-back result and any skipped cleanup or retained branch.
function emitMergeBackSuccessToast(
  result: MergeBackManagedWorktreeResult,
  fallbackSource: string,
  fallbackTarget: string,
  removeAfterMerge: boolean,
): void {
  const source = result.sourceBranch ?? fallbackSource;
  const target = result.targetBranch ?? fallbackTarget;
  if (result.status === "already_merged") {
    appToast.info(
      String(
        i18n.t("worktreeManage.mergeBack.alreadyMergedNotice", {
          source,
          target,
        }),
      ),
    );
  } else {
    const key = result.removedWorktree
      ? "worktreeManage.mergeBack.mergedAndCleanedNotice"
      : "worktreeManage.mergeBack.mergedNotice";
    appToast.success(String(i18n.t(key, { source, target })));
  }
  if (result.branchRetentionReason) {
    appToast.info(
      String(
        i18n.t(worktreeBranchRetentionReasonKey(result.branchRetentionReason), {
          branch: source,
        }),
      ),
    );
  } else if (removeAfterMerge && !result.removedWorktree) {
    appToast.info(
      String(i18n.t("worktreeManage.mergeBack.cleanupSkippedNotice")),
    );
  }
}

// Executes local merge-back for the active inline panel, updating errors or refreshing the dialog.
export async function executeSubmitMergeBack(
  get: () => ManagedWorktreesDialogState,
  set: StoreApi<ManagedWorktreesDialogState>["setState"],
  getSessionGen: () => number,
  callbacks: WorktreeMutationCallbacks,
): Promise<boolean> {
  const state = get();
  const panel = state.mergeBackPanel;
  const workspaceId = state.workspaceId;
  if (!panel || !workspaceId || state.merging || state.removing) return false;

  const expectedSessionGen = getSessionGen();
  set({
    merging: true,
    mergeBackPanel: {
      ...panel,
      errorMessage: null,
      conflictFiles: [],
      blockers: [],
    },
  });

  try {
    const result = await mergeBackManagedWorktree({
      workspaceId,
      worktreePath: panel.worktreePath,
      targetBranch: panel.targetBranch || null,
      strategy: panel.strategy,
      removeAfterMerge: panel.removeAfterMerge,
    });

    if (result.status === "merged" || result.status === "already_merged") {
      emitMergeBackSuccessToast(
        result,
        panel.sourceBranch,
        panel.targetBranch,
        panel.removeAfterMerge,
      );
      if (result.removedWorktree) {
        callbacks.notifyRemoved(workspaceId, panel.worktreePath);
        await callbacks.syncActiveThread(workspaceId, panel.worktreePath);
      }
      await callbacks.invalidateQueries();
      if (getSessionGen() !== expectedSessionGen) return true;
      set({ merging: false, mergeBackPanel: null });
      await get().reload();
      return true;
    }

    if (getSessionGen() !== expectedSessionGen) return false;
    set((prev) => ({
      merging: false,
      mergeBackPanel: prev.mergeBackPanel
        ? {
            ...prev.mergeBackPanel,
            errorMessage: formatMergeBackErrorMessage(result),
            conflictFiles: result.conflictFiles,
            blockers: result.blockers,
          }
        : null,
    }));
    return false;
  } catch (error) {
    if (getSessionGen() !== expectedSessionGen) return false;
    const message =
      extractErrorMessage(error) ??
      String(i18n.t("worktreeManage.mergeBack.errorFailed"));
    set((prev) => ({
      merging: false,
      mergeBackPanel: prev.mergeBackPanel
        ? {
            ...prev.mergeBackPanel,
            errorMessage: message,
            conflictFiles: [],
            blockers: [],
          }
        : null,
    }));
    return false;
  }
}

// Emits a concise summary toast after bulk cleanup completes.
function emitBulkCleanupSummaryToast(
  result: BulkCleanupManagedWorktreesResult,
): void {
  const cleaned = result.removedPaths.length + result.prunedPaths.length;
  if (cleaned === 0) {
    appToast.info(
      String(i18n.t("worktreeManage.bulkCleanup.nothingCleanedNotice")),
    );
    return;
  }
  if (result.skipped.length > 0) {
    appToast.success(
      String(
        i18n.t("worktreeManage.bulkCleanup.summaryWithSkippedNotice", {
          cleaned,
          skipped: result.skipped.length,
        }),
      ),
    );
    return;
  }
  appToast.success(
    String(
      i18n.t("worktreeManage.bulkCleanup.summaryNotice", {
        cleaned,
        branches: result.deletedBranches.length,
      }),
    ),
  );
}

// Executes safe bulk cleanup for the workspace, syncing removed execution roots and reloading the list.
export async function executeConfirmBulkCleanup(
  get: () => ManagedWorktreesDialogState,
  set: StoreApi<ManagedWorktreesDialogState>["setState"],
  getSessionGen: () => number,
  callbacks: WorktreeMutationCallbacks,
): Promise<boolean> {
  const state = get();
  const confirm = state.bulkCleanupConfirm;
  const workspaceId = state.workspaceId;
  if (!confirm || !workspaceId || state.bulkCleaning || state.removing) {
    return false;
  }

  const expectedSessionGen = getSessionGen();
  set({
    bulkCleaning: true,
    bulkCleanupConfirm: { ...confirm, errorMessage: null },
  });

  try {
    const result = await bulkCleanupManagedWorktrees({
      workspaceId,
      deleteMergedBranches: confirm.deleteMergedBranches,
    });
    const touchedPaths = [...result.removedPaths, ...result.prunedPaths];
    for (const path of touchedPaths) {
      callbacks.notifyRemoved(workspaceId, path);
    }
    await Promise.all([
      callbacks.invalidateQueries(),
      ...touchedPaths.map((path) =>
        callbacks.syncActiveThread(workspaceId, path),
      ),
    ]);
    emitBulkCleanupSummaryToast(result);
    if (getSessionGen() !== expectedSessionGen) return true;
    set({ bulkCleaning: false, bulkCleanupConfirm: null });
    await get().reload();
    return true;
  } catch (error) {
    if (getSessionGen() !== expectedSessionGen) return false;
    const message =
      extractErrorMessage(error) ??
      String(i18n.t("worktreeManage.bulkCleanup.failed"));
    set((prev) => ({
      bulkCleaning: false,
      bulkCleanupConfirm: prev.bulkCleanupConfirm
        ? { ...prev.bulkCleanupConfirm, errorMessage: message }
        : null,
    }));
    return false;
  }
}

// Dispatches detected merge-back preflight conflicts to the active main-repo chat thread and closes the dialog on success.
export async function executeResolveMergeBackConflictsWithAgent(
  get: () => ManagedWorktreesDialogState,
  set: StoreApi<ManagedWorktreesDialogState>["setState"],
  mainRepoPath?: string | null,
): Promise<boolean> {
  const state = get();
  const panel = state.mergeBackPanel;
  if (
    !panel ||
    panel.conflictFiles.length === 0 ||
    state.merging ||
    state.dispatchingConflictToAgent
  ) {
    return false;
  }
  set({ dispatchingConflictToAgent: true });
  try {
    const ok = await dispatchGitConflictPromptToActiveThread({
      prompt: (snapshot) =>
        buildWorktreeMergeConflictPrompt({
          sourceBranch: panel.sourceBranch,
          targetBranch: panel.targetBranch,
          strategy: panel.strategy,
          worktreePath: panel.worktreePath,
          mainRepoPath: mainRepoPath ?? snapshot.thread.workspace,
          conflictFiles: panel.conflictFiles,
        }),
      fallbackError: String(
        i18n.t("worktreeManage.mergeBack.resolveWithAgentFailed"),
      ),
      targetWorkspaceId: state.workspaceId,
      requireMainWorkspaceRoot: true,
    });
    if (ok) {
      appToast.success(
        String(i18n.t("worktreeManage.mergeBack.resolveWithAgentSuccess")),
      );
      get().closeDialog();
    }
    return ok;
  } finally {
    set({ dispatchingConflictToAgent: false });
  }
}

// Builds the Zustand action slice for inline local merge-back and safe bulk cleanup.
export function createMergeAndBulkActions(
  get: () => ManagedWorktreesDialogState,
  set: StoreApi<ManagedWorktreesDialogState>["setState"],
  getSessionGen: () => number,
  callbacks: WorktreeMutationCallbacks,
): Pick<
  ManagedWorktreesDialogState,
  | "openMergeBack"
  | "closeMergeBack"
  | "setMergeBackTargetBranch"
  | "setMergeBackStrategy"
  | "setMergeBackRemoveAfterMerge"
  | "submitMergeBack"
  | "resolveMergeBackConflictsWithAgent"
  | "requestBulkCleanup"
  | "cancelBulkCleanup"
  | "setBulkCleanupDeleteMergedBranches"
  | "confirmBulkCleanup"
> {
  return {
    openMergeBack: (worktree) =>
      executeOpenMergeBack(get, set, worktree, getSessionGen),
    closeMergeBack: () => {
      if (get().merging) return;
      set({ mergeBackPanel: null });
    },
    setMergeBackTargetBranch: (targetBranch) => {
      set((state) =>
        state.mergeBackPanel
          ? {
              mergeBackPanel: {
                ...state.mergeBackPanel,
                targetBranch,
                errorMessage: null,
                conflictFiles: [],
              },
            }
          : state,
      );
    },
    setMergeBackStrategy: (strategy) => {
      set((state) =>
        state.mergeBackPanel
          ? {
              mergeBackPanel: {
                ...state.mergeBackPanel,
                strategy,
                errorMessage: null,
                conflictFiles: [],
              },
            }
          : state,
      );
    },
    setMergeBackRemoveAfterMerge: (removeAfterMerge) => {
      set((state) =>
        state.mergeBackPanel
          ? {
              mergeBackPanel: {
                ...state.mergeBackPanel,
                removeAfterMerge,
              },
            }
          : state,
      );
    },
    submitMergeBack: () =>
      executeSubmitMergeBack(get, set, getSessionGen, callbacks),
    resolveMergeBackConflictsWithAgent: (mainRepoPath) =>
      executeResolveMergeBackConflictsWithAgent(get, set, mainRepoPath),
    requestBulkCleanup: () => {
      const state = get();
      if (state.removing || state.merging || state.bulkCleaning) return;
      set({
        bulkCleanupConfirm: {
          deleteMergedBranches: true,
          errorMessage: null,
        },
      });
    },
    cancelBulkCleanup: () => {
      if (get().bulkCleaning) return;
      set({ bulkCleanupConfirm: null });
    },
    setBulkCleanupDeleteMergedBranches: (deleteMergedBranches) => {
      set((state) =>
        state.bulkCleanupConfirm
          ? {
              bulkCleanupConfirm: {
                ...state.bulkCleanupConfirm,
                deleteMergedBranches,
              },
            }
          : state,
      );
    },
    confirmBulkCleanup: () =>
      executeConfirmBulkCleanup(get, set, getSessionGen, callbacks),
  };
}
