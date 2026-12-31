/**
 * Dedicated Zustand store coordinating the Managed Worktrees management dialog, live backend listing
 * with stale-response sequence protection, safe removal confirmation state, force escalation,
 * structured blocker reporting, stale-record pruning, and
 * immediate active-thread projection refresh so ThreadView transitions to read-only in place.
 */

import type {
  ManagedWorktreeInfo,
  ManagedWorktreeListResult,
  RemoveManagedWorktreeResult,
  WorktreeDirtySummary,
  WorktreeProbeUpdate,
  WorktreeRemovalBlocker,
} from "@pamu/contracts";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import {
  listManagedWorktrees,
  pruneManagedWorktrees,
  removeManagedWorktree,
  setWorkspaceAutoRunWorktreeSetup,
  setWorkspaceTrustedRepoScripts,
  startWorktreeArchive,
  waitWorktreeSetup,
} from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import { useWorkspaceFilePreviewStore } from "@/features/workspace/file-preview";
import {
  requestRepoScriptTrustConfirmation,
  useWorkspaceScriptsStore,
} from "@/features/workspace/scripts";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  resolveWorktreeRemovalFailureMessage,
  THREADS_QUERY_KEY,
  WORKSPACES_QUERY_KEY,
} from "@/features/workspace/workspaceCommands";
import { applyWorktreeProbeUpdate } from "@/features/workspace/worktreeShared";
import i18n, { extractErrorMessage } from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { appQueryClient } from "@/lib/queryClient";
import { appToast, useWorkbenchSyncStore } from "@/state";
import {
  requiresWorktreeForceConfirmation,
  worktreeBranchRetentionReasonKey,
} from "./worktreeManageModel";

export interface WorktreeRowError {
  message: string;
  blockers: WorktreeRemovalBlocker[];
}

export interface RemoveWorktreeConfirmState {
  worktree: ManagedWorktreeInfo;
  dirty: WorktreeDirtySummary | null;
  locked: boolean;
  lockReason: string | null;
  hasSubmodules: boolean;
  probePending: boolean;
  serverRequiresForce: boolean;
  forceConfirmed: boolean;
  deleteMergedBranch: boolean;
  blockers: WorktreeRemovalBlocker[];
  errorMessage: string | null;
}

export interface ManagedWorktreesDialogState {
  open: boolean;
  workspaceId: string | null;
  list: ManagedWorktreeListResult | null;
  loading: boolean;
  loadError: string | null;
  pruningPath: string | null;
  rowErrors: Record<string, WorktreeRowError>;
  confirmTarget: RemoveWorktreeConfirmState | null;
  removing: boolean;
  togglingAutoRun: boolean;
  openDialog: (workspaceId: string) => Promise<void>;
  closeDialog: () => void;
  reload: () => Promise<void>;
  requestRemove: (worktree: ManagedWorktreeInfo) => void;
  cancelRemove: () => void;
  setForceConfirmed: (checked: boolean) => void;
  setDeleteMergedBranch: (checked: boolean) => void;
  confirmRemove: () => Promise<boolean>;
  pruneWorktree: (worktree: ManagedWorktreeInfo) => Promise<boolean>;
  toggleAutoRunWorktreeSetup: (next: boolean) => Promise<boolean>;
  reset: () => void;
}

// Refreshes the active thread projection snapshot when the active thread is bound to the removed worktree.
async function syncActiveThreadIfMatchingWorktree(
  workspaceId: string,
  worktreePath: string,
): Promise<void> {
  const projection = threadProjectionStore.getState();
  const activeThreadId = projection.activeThreadId;
  if (!activeThreadId) return;
  const activeThread =
    projection.projections[activeThreadId]?.snapshot?.thread ?? null;
  if (!activeThread || activeThread.workspaceId !== workspaceId) return;
  const activeRootKey = buildExecutionRootKey(
    activeThread.workspaceId,
    activeThread.worktreePath,
  );
  const removedRootKey = buildExecutionRootKey(workspaceId, worktreePath);
  if (activeRootKey === removedRootKey) {
    await projection.syncActiveThreadSnapshot();
  }
}

// Invalidates workspace, active-thread, and archived-thread query caches after worktree changes.
async function invalidateWorkspaceQueries(): Promise<void> {
  await Promise.all([
    appQueryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
    appQueryClient.invalidateQueries({
      queryKey: ARCHIVED_THREADS_QUERY_KEY,
    }),
    appQueryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
  ]);
}

// Removes one row error entry immutably when present.
function clearRowError(
  rowErrors: Record<string, WorktreeRowError>,
  path: string,
): Record<string, WorktreeRowError> {
  if (!(path in rowErrors)) return rowErrors;
  const next = { ...rowErrors };
  delete next[path];
  return next;
}

// Returns the clean idle initial slice shared by initial mount, close, and test reset.
function createIdleDialogSlice(): Pick<
  ManagedWorktreesDialogState,
  | "open"
  | "workspaceId"
  | "list"
  | "loading"
  | "loadError"
  | "pruningPath"
  | "rowErrors"
  | "confirmTarget"
  | "removing"
  | "togglingAutoRun"
> {
  return {
    open: false,
    workspaceId: null,
    list: null,
    loading: false,
    loadError: null,
    pruningPath: null,
    rowErrors: {},
    confirmTarget: null,
    removing: false,
    togglingAutoRun: false,
  };
}

// Creates a staged confirmation target snapshot from one worktree row.
function createConfirmTarget(
  worktree: ManagedWorktreeInfo,
): RemoveWorktreeConfirmState {
  return {
    worktree,
    dirty: worktree.dirty,
    locked: worktree.locked,
    lockReason: worktree.lockReason,
    hasSubmodules: worktree.hasSubmodules,
    probePending: worktree.probePending,
    serverRequiresForce: false,
    forceConfirmed: false,
    deleteMergedBranch: false,
    blockers: [],
    errorMessage: null,
  };
}

// Applies one live probe update to both the listed worktree rows and any open confirm modal for that path.
function applyProbeUpdateToDialogState(
  state: ManagedWorktreesDialogState,
  update: WorktreeProbeUpdate,
): Partial<ManagedWorktreesDialogState> {
  if (!state.list) return {};
  const nextWorktrees = applyWorktreeProbeUpdate(state.list.worktrees, update);
  const nextConfirm =
    state.confirmTarget && state.confirmTarget.worktree.path === update.path
      ? {
          ...state.confirmTarget,
          worktree: {
            ...state.confirmTarget.worktree,
            dirty: update.dirty,
            hasSubmodules: update.hasSubmodules,
            probePending: false,
          },
          dirty: update.dirty,
          hasSubmodules: update.hasSubmodules,
          probePending: false,
        }
      : state.confirmTarget;
  return {
    list: { ...state.list, worktrees: nextWorktrees },
    confirmTarget: nextConfirm,
  };
}

// Runs a configured `archiveCommand` in a labeled terminal tab before removing a healthy managed worktree.
async function runWorktreeArchiveHook(
  workspaceId: string,
  worktree: ManagedWorktreeInfo,
  archiveCommand: string,
  trustedRepoScripts: boolean,
): Promise<boolean> {
  if (!trustedRepoScripts) {
    const decision = await requestRepoScriptTrustConfirmation({
      workspaceId,
      workspaceName: worktree.repoName,
      scriptName: "Worktree Archive",
      command: archiveCommand,
    });
    if (!decision.run) return true;
    if (decision.rememberTrust) {
      await setWorkspaceTrustedRepoScripts({ workspaceId, trusted: true });
    }
  }

  const started = await startWorktreeArchive({
    workspaceId,
    worktreePath: worktree.path,
    label: "Worktree Archive",
    cols: 120,
    rows: 32,
  });
  useWorkbenchSyncStore.getState().requestAdoptTerminalSession({
    root: {
      workspaceId,
      workspaceName: worktree.repoName,
      worktreePath: worktree.path,
      rootKey: buildExecutionRootKey(workspaceId, worktree.path),
    },
    session: started.terminal,
    openDrawer: true,
  });
  const settled = await waitWorktreeSetup(started.terminal.terminalId);
  return (
    !settled.cancelled && (settled.exitCode === null || settled.exitCode === 0)
  );
}

// Executes one safe worktree removal attempt, handling removed/requires_force/blocked/error outcomes.
async function executeConfirmRemove(
  get: () => ManagedWorktreesDialogState,
  set: StoreApi<ManagedWorktreesDialogState>["setState"],
  getSessionGen: () => number,
): Promise<boolean> {
  const state = get();
  const target = state.confirmTarget;
  const workspaceId = state.workspaceId;
  if (!target || !workspaceId || state.removing) return false;

  const needsForce = requiresWorktreeForceConfirmation({
    health: target.worktree.health,
    dirty: target.dirty,
    locked: target.locked,
    hasSubmodules: target.hasSubmodules,
    probePending: target.probePending,
    serverRequiresForce: target.serverRequiresForce,
  });
  if (needsForce && !target.forceConfirmed) return false;

  const expectedSessionGen = getSessionGen();
  set({
    removing: true,
    rowErrors: clearRowError(state.rowErrors, target.worktree.path),
    confirmTarget: { ...target, blockers: [], errorMessage: null },
  });

  try {
    const rootKey = buildExecutionRootKey(workspaceId, target.worktree.path);
    const cachedSnapshot =
      useWorkspaceScriptsStore.getState().snapshotsByRoot[rootKey] ?? null;
    const isHealthy =
      target.worktree.health !== "missing" &&
      target.worktree.health !== "crash_leftover";
    if (isHealthy && cachedSnapshot?.archiveCommand) {
      const archiveOk = await runWorktreeArchiveHook(
        workspaceId,
        target.worktree,
        cachedSnapshot.archiveCommand,
        cachedSnapshot.trustedRepoScripts,
      );
      if (getSessionGen() !== expectedSessionGen) return false;
      if (!archiveOk) {
        return applyRemovalFailureState(
          set,
          target.worktree.path,
          i18n.t("workspaceScripts.archiveFailedToast"),
        );
      }
    }
    const result = await removeManagedWorktree({
      workspaceId,
      worktreePath: target.worktree.path,
      force: needsForce ? target.forceConfirmed : false,
      deleteMergedBranch: target.deleteMergedBranch,
    });
    return await settleRemoveResult(
      get,
      set,
      workspaceId,
      target,
      result,
      expectedSessionGen,
      getSessionGen,
    );
  } catch (error) {
    if (getSessionGen() !== expectedSessionGen) return false;
    const message =
      extractErrorMessage(error) ?? i18n.t("worktreeManage.removeFailed");
    return applyRemovalFailureState(set, target.worktree.path, message);
  }
}

// Applies a non-blocker removal failure message to both the confirm dialog and row error map.
function applyRemovalFailureState(
  set: StoreApi<ManagedWorktreesDialogState>["setState"],
  worktreePath: string,
  message: string,
): false {
  set((prev) => ({
    removing: false,
    confirmTarget: prev.confirmTarget
      ? { ...prev.confirmTarget, blockers: [], errorMessage: message }
      : null,
    rowErrors: {
      ...prev.rowErrors,
      [worktreePath]: { message, blockers: [] },
    },
  }));
  return false;
}

// Clears local preview tabs & terminal slices and notifies active projections after a worktree disappears.
function notifyRemovedWorktreeEffects(
  workspaceId: string,
  worktreePath: string,
): void {
  useWorkspaceFilePreviewStore
    .getState()
    .closeExecutionRootTabs(buildExecutionRootKey(workspaceId, worktreePath));
  useWorkbenchSyncStore.getState().notifyExecutionRootRemoved({
    workspaceId,
    worktreePath,
  });
}

// Reconciles backend `RemoveManagedWorktreeResult` status into dialog state, editor cleanup, and active thread refresh.
async function settleRemoveResult(
  get: () => ManagedWorktreesDialogState,
  set: StoreApi<ManagedWorktreesDialogState>["setState"],
  workspaceId: string,
  target: RemoveWorktreeConfirmState,
  result: RemoveManagedWorktreeResult,
  expectedSessionGen: number,
  getSessionGen: () => number,
): Promise<boolean> {
  switch (result.status) {
    case "removed": {
      if (target.deleteMergedBranch) {
        if (result.deletedBranch) {
          appToast.success(
            String(
              i18n.t("worktreeManage.removedWithBranchDeletedNotice", {
                branch: result.deletedBranch,
              }),
            ),
          );
        } else if (result.branchRetentionReason) {
          appToast.info(
            String(
              i18n.t(
                worktreeBranchRetentionReasonKey(result.branchRetentionReason),
                {
                  branch:
                    result.branchPreserved ?? target.worktree.branch ?? "",
                },
              ),
            ),
          );
        }
      }
      notifyRemovedWorktreeEffects(workspaceId, target.worktree.path);
      await Promise.all([
        invalidateWorkspaceQueries(),
        syncActiveThreadIfMatchingWorktree(workspaceId, target.worktree.path),
      ]);
      if (getSessionGen() !== expectedSessionGen) return true;
      set((prev) => ({
        removing: false,
        confirmTarget: null,
        rowErrors: clearRowError(prev.rowErrors, target.worktree.path),
      }));
      await get().reload();
      return true;
    }
    case "requires_force": {
      if (getSessionGen() !== expectedSessionGen) return false;
      set((prev) => ({
        removing: false,
        confirmTarget: prev.confirmTarget
          ? {
              ...prev.confirmTarget,
              dirty: result.dirty ?? prev.confirmTarget.dirty,
              locked: result.locked,
              lockReason: result.lockReason,
              hasSubmodules: result.hasSubmodules,
              probePending: false,
              serverRequiresForce: true,
              forceConfirmed: false,
              blockers: [],
              errorMessage: null,
            }
          : null,
      }));
      return false;
    }
    case "failed": {
      if (getSessionGen() !== expectedSessionGen) return false;
      return applyRemovalFailureState(
        set,
        target.worktree.path,
        resolveWorktreeRemovalFailureMessage(result),
      );
    }
    case "blocked": {
      if (getSessionGen() !== expectedSessionGen) return false;
      const blockedMessage = i18n.t("worktreeManage.blockedSummary");
      set((prev) => ({
        removing: false,
        confirmTarget: prev.confirmTarget
          ? {
              ...prev.confirmTarget,
              blockers: result.blockers,
              errorMessage: result.blockers.length > 0 ? null : blockedMessage,
            }
          : null,
        rowErrors: {
          ...prev.rowErrors,
          [target.worktree.path]: {
            message: blockedMessage,
            blockers: result.blockers,
          },
        },
      }));
      return false;
    }
  }
}

// Prunes stale missing/prunable worktree metadata for the active dialog workspace and reloads the list.
async function executePruneWorktree(
  get: () => ManagedWorktreesDialogState,
  set: StoreApi<ManagedWorktreesDialogState>["setState"],
  worktree: ManagedWorktreeInfo,
  getSessionGen: () => number,
): Promise<boolean> {
  const state = get();
  const workspaceId = state.workspaceId;
  if (!workspaceId || state.removing || state.pruningPath !== null) {
    return false;
  }
  const expectedSessionGen = getSessionGen();
  set({
    pruningPath: worktree.path,
    rowErrors: clearRowError(state.rowErrors, worktree.path),
  });
  try {
    await pruneManagedWorktrees(workspaceId);
    notifyRemovedWorktreeEffects(workspaceId, worktree.path);
    await Promise.all([
      invalidateWorkspaceQueries(),
      syncActiveThreadIfMatchingWorktree(workspaceId, worktree.path),
    ]);
    if (getSessionGen() !== expectedSessionGen) return true;
    set({ pruningPath: null });
    await get().reload();
    return true;
  } catch (error) {
    if (getSessionGen() !== expectedSessionGen) return false;
    const message =
      extractErrorMessage(error) ?? i18n.t("worktreeManage.pruneFailed");
    set((prev) => ({
      pruningPath: null,
      rowErrors: {
        ...prev.rowErrors,
        [worktree.path]: { message, blockers: [] },
      },
    }));
    return false;
  }
}

// Fetches the latest live managed worktree listing, applying async probe updates with stale-sequence guards.
async function executeReloadWorktrees(
  get: () => ManagedWorktreesDialogState,
  set: StoreApi<ManagedWorktreesDialogState>["setState"],
  nextListSeq: () => number,
  getListSeq: () => number,
): Promise<void> {
  const workspaceId = get().workspaceId;
  if (!workspaceId) return;
  const seq = nextListSeq();
  let metadataSettled = false;
  const bufferedProbes = new Map<string, WorktreeProbeUpdate>();
  set({ loading: true, loadError: null });
  try {
    const result = await listManagedWorktrees(workspaceId, {
      requestSeq: seq,
      onProbeUpdate: (update) => {
        if (
          seq !== getListSeq() ||
          update.requestSeq !== seq ||
          update.workspaceId !== workspaceId ||
          !get().open
        ) {
          return;
        }
        if (!metadataSettled) {
          bufferedProbes.set(update.path, update);
          return;
        }
        set((prev) => applyProbeUpdateToDialogState(prev, update));
      },
    });
    if (seq !== getListSeq()) return;
    metadataSettled = true;
    let worktrees = result.worktrees;
    for (const update of bufferedProbes.values()) {
      worktrees = applyWorktreeProbeUpdate(worktrees, update);
    }
    bufferedProbes.clear();
    set({
      list: { ...result, worktrees },
      loading: false,
      loadError: null,
    });
  } catch (error) {
    if (seq !== getListSeq()) return;
    set({
      loading: false,
      loadError:
        extractErrorMessage(error) ?? i18n.t("worktreeManage.loadFailed"),
    });
  }
}

// Creates an isolated Managed Worktrees dialog store backed by the shared desktop transport facade.
export function createManagedWorktreesDialogStore(): UseBoundStore<
  StoreApi<ManagedWorktreesDialogState>
> {
  let listSeq = 0;
  let sessionGen = 0;
  const nextListSeq = () => ++listSeq;
  const getListSeq = () => listSeq;
  const getSessionGen = () => sessionGen;

  return create<ManagedWorktreesDialogState>((set, get) => ({
    ...createIdleDialogSlice(),

    // Opens the dialog for one workspace and triggers a live backend worktree reconciliation.
    openDialog: async (workspaceId) => {
      sessionGen += 1;
      listSeq += 1;
      set({
        ...createIdleDialogSlice(),
        open: true,
        workspaceId,
        loading: true,
      });
      await get().reload();
    },

    // Closes the dialog unless a removal or prune operation is actively running.
    closeDialog: () => {
      const state = get();
      if (state.removing || state.pruningPath !== null) return;
      sessionGen += 1;
      listSeq += 1;
      set(createIdleDialogSlice());
    },

    // Fetches the latest live managed worktree listing, applying async probe updates with stale-sequence guards.
    reload: () => executeReloadWorktrees(get, set, nextListSeq, getListSeq),

    // Stages one managed worktree for confirmation inside the safe removal modal.
    requestRemove: (worktree) => {
      if (get().removing || worktree.health === "creating") return;
      set({ confirmTarget: createConfirmTarget(worktree) });
      const workspaceId = get().workspaceId;
      if (
        workspaceId &&
        worktree.health !== "missing" &&
        worktree.health !== "crash_leftover"
      ) {
        void useWorkspaceScriptsStore
          .getState()
          .loadScripts(workspaceId, worktree.path);
      }
    },

    // Dismisses the removal confirmation modal unless removal is actively executing.
    cancelRemove: () => {
      if (get().removing) return;
      set({ confirmTarget: null });
    },

    // Toggles explicit user opt-in for discarding uncommitted changes or force-unlocking.
    setForceConfirmed: (checked) => {
      set((state) =>
        state.confirmTarget
          ? {
              confirmTarget: {
                ...state.confirmTarget,
                forceConfirmed: checked,
              },
            }
          : state,
      );
    },

    // Toggles optional safe deletion (`git branch -d`) of the worktree's local branch if already merged.
    setDeleteMergedBranch: (checked) => {
      set((state) =>
        state.confirmTarget
          ? {
              confirmTarget: {
                ...state.confirmTarget,
                deleteMergedBranch: checked,
              },
            }
          : state,
      );
    },

    // Executes safe worktree removal through the backend removal gate with force and blocker handling.
    confirmRemove: () => executeConfirmRemove(get, set, getSessionGen),

    // Prunes stale missing/prunable worktree metadata for the workspace and reloads the live list.
    pruneWorktree: (worktree) =>
      executePruneWorktree(get, set, worktree, getSessionGen),

    // Toggles workspace-level automatic execution of `.pamu/worktree-setup.json`.
    toggleAutoRunWorktreeSetup: async (next) => {
      const workspaceId = get().workspaceId;
      if (!workspaceId || get().togglingAutoRun) return false;
      set({ togglingAutoRun: true });
      try {
        await setWorkspaceAutoRunWorktreeSetup({
          workspaceId,
          autoRunWorktreeSetup: next,
        });
        await appQueryClient.invalidateQueries({
          queryKey: WORKSPACES_QUERY_KEY,
        });
        set({ togglingAutoRun: false });
        return true;
      } catch (error) {
        set({ togglingAutoRun: false });
        appToast.error(
          extractErrorMessage(error) ||
            String(i18n.t("worktreeManage.autoRunToggleError")),
        );
        return false;
      }
    },

    // Resets dialog state completely for clean isolation between unit tests.
    reset: () => {
      sessionGen += 1;
      listSeq += 1;
      set(createIdleDialogSlice());
    },
  }));
}

/** Application singleton store backing `<ManagedWorktreesDialog />`. */
export const useManagedWorktreesDialogStore =
  createManagedWorktreesDialogStore();

// Imperative helper opening the Managed Worktrees dialog for a local Git workspace.
export function openManagedWorktreesDialog(workspaceId: string): void {
  void useManagedWorktreesDialogStore.getState().openDialog(workspaceId);
}
