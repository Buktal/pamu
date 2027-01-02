/**
 * Headless Zustand store coordinating the checkpoint restore preview dialog lifecycle,
 * `turn`/`cumulative` scope switching, per-file selection and overwrite-confirmation gating,
 * inline dual-mode diff caching, TOCTOU conflict re-verification, real-time workbench sync,
 * and the global in-flight restore lock shared with timeline cards and `isBlockingModalOpen()`.
 */
import type {
  CheckpointDiffMode,
  CheckpointRestorePreview,
  CheckpointRestoreScope,
  RestoreCheckpointResult,
  TurnCheckpointSummary,
} from "@pamu/contracts";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { restoreCheckpoint } from "@/agent/client";
import i18n from "@/i18n";
import { normalizeExecutionRootPathKey } from "@/lib/executionRoot";
import { useWorkbenchSyncStore } from "@/state";
import {
  canSubmitCheckpointRestore,
  parseCheckpointError,
  requiresConflictOverwriteConfirmation,
} from "./checkpointRestoreModel";
import {
  buildInlineDiffCacheKey,
  collectAffectedRestorePaths,
  createRestoreSelectionAndDiffActions,
  createToctouConflictResetPatch,
  INITIAL_RESTORE_SESSION_STATE,
  loadRestorePreview,
  type RestoreSessionAdapter,
  type RestoreSessionDataState,
} from "./restoreSessionController";

export { buildInlineDiffCacheKey };

export interface CheckpointRestoreDialogRequest {
  threadId: string;
  turnId: string;
  checkpoint: TurnCheckpointSummary;
  executionRoot: string;
  scope: CheckpointRestoreScope;
}

export interface OpenCheckpointRestoreDialogInput {
  threadId: string;
  turnId: string;
  checkpoint: TurnCheckpointSummary;
  executionRoot: string;
  scope?: CheckpointRestoreScope;
}

const UNSCOPED_RESTORE_LOCK_KEY = "*";

export interface ActiveCheckpointRestoreLock {
  threadId: string;
  turnId: string;
  executionRoot: string | null;
  rootKey: string;
}

export interface CheckpointRestoreDialogDataState
  extends RestoreSessionDataState {
  open: boolean;
  request: CheckpointRestoreDialogRequest | null;
  restoreInProgress: boolean;
  activeRestoreThreadId: string | null;
  activeRestoreTurnId: string | null;
  activeRestoreLocksByRoot: Readonly<
    Record<string, ActiveCheckpointRestoreLock>
  >;
}

// Normalizes an optional execution root into its lock key, falling back to an unscoped lock when omitted.
function toRestoreLockKey(executionRoot?: string | null): string {
  const normalized = executionRoot
    ? normalizeExecutionRootPathKey(executionRoot)
    : "";
  return normalized || UNSCOPED_RESTORE_LOCK_KEY;
}

// Returns whether a checkpoint restore lock is currently held for `executionRoot` (normalized per ADR 0012).
export function isCheckpointRestoreActiveForRoot(
  state: Pick<CheckpointRestoreDialogDataState, "activeRestoreLocksByRoot">,
  executionRoot?: string | null,
): boolean {
  const locks = state.activeRestoreLocksByRoot;
  if (UNSCOPED_RESTORE_LOCK_KEY in locks) return true;
  const normalized = executionRoot
    ? normalizeExecutionRootPathKey(executionRoot)
    : "";
  if (!normalized) {
    return Object.keys(locks).length > 0;
  }
  return normalized in locks;
}

// Derives summary lock flags from the active per-root lock registry.
function summarizeRestoreLocks(
  locks: Readonly<Record<string, ActiveCheckpointRestoreLock>>,
): Pick<
  CheckpointRestoreDialogDataState,
  | "restoreInProgress"
  | "activeRestoreThreadId"
  | "activeRestoreTurnId"
  | "activeRestoreLocksByRoot"
> {
  const entries = Object.values(locks);
  const first = entries[0] ?? null;
  return {
    restoreInProgress: entries.length > 0,
    activeRestoreThreadId: first?.threadId ?? null,
    activeRestoreTurnId: first?.turnId ?? null,
    activeRestoreLocksByRoot: locks,
  };
}

export interface CheckpointRestoreDialogState
  extends CheckpointRestoreDialogDataState {
  openDialog: (input: OpenCheckpointRestoreDialogInput) => void;
  closeDialog: () => void;
  requestClose: () => void;
  acquireRestoreLock: (target: {
    threadId: string;
    turnId: string;
    executionRoot?: string | null;
  }) => symbol | null;
  releaseRestoreLock: (token: symbol) => void;
  loadPreview: (
    scopeOverride?: CheckpointRestoreScope,
  ) => Promise<CheckpointRestorePreview | null>;
  setScope: (scope: CheckpointRestoreScope) => Promise<void>;
  toggleFileSelection: (path: string) => void;
  setAllSafeSelected: (checked: boolean) => void;
  setConfirmOverwriteConflicts: (confirmed: boolean) => void;
  toggleExpandedDiffPath: (path: string) => Promise<void>;
  setInlineDiffMode: (mode: CheckpointDiffMode) => Promise<void>;
  retryInlineDiff: () => Promise<void>;
  submitRestore: () => Promise<RestoreCheckpointResult | null>;
  reset: () => void;
}

const INITIAL_STATE: CheckpointRestoreDialogDataState = {
  open: false,
  request: null,
  restoreInProgress: false,
  activeRestoreThreadId: null,
  activeRestoreTurnId: null,
  activeRestoreLocksByRoot: {},
  ...INITIAL_RESTORE_SESSION_STATE,
};

interface RestoreDialogRuntime
  extends RestoreSessionAdapter<CheckpointRestoreDialogState> {
  sessionGen: number;
  lockTokens: Map<symbol, string>;
}

// Submits the confirmed selective restore under an owned lock token and handles TOCTOU refresh.
async function runSubmitRestore(
  rt: RestoreDialogRuntime,
): Promise<RestoreCheckpointResult | null> {
  const state = rt.get();
  const { request, preview } = state;
  if (
    !request ||
    !preview ||
    !canSubmitCheckpointRestore({
      preview,
      selectedPaths: state.selectedPaths,
      confirmOverwriteConflicts: state.confirmOverwriteConflicts,
      submitting: state.submitting,
      loading: state.previewLoading,
      scope: request.scope,
      previewError: state.previewError,
    })
  ) {
    return null;
  }

  const lockToken = rt.get().acquireRestoreLock({
    threadId: request.threadId,
    turnId: request.turnId,
    executionRoot: request.executionRoot,
  });
  if (!lockToken) {
    rt.set({
      submitError: {
        message: i18n.t("checkpoints.disabledRestoreInProgress"),
        errorId: null,
        code: null,
        isConflictConfirmationRequired: false,
      },
    });
    return null;
  }

  const selectedList = preview.files
    .filter((file) => state.selectedPaths.has(file.path))
    .map((file) => file.path);
  const hasConflictsSelected = requiresConflictOverwriteConfirmation(
    preview.files,
    state.selectedPaths,
  );

  const expectedSessionGen = rt.sessionGen;
  rt.set({
    submitting: true,
    submitError: null,
    toctouRefreshed: false,
  });

  let lockReleased = false;
  const releaseLock = () => {
    if (lockReleased) return;
    lockReleased = true;
    rt.get().releaseRestoreLock(lockToken);
  };

  try {
    const result = await restoreCheckpoint({
      threadId: request.threadId,
      turnId: request.turnId,
      scope: request.scope,
      selectedPaths: selectedList,
      allowOverwriteConflicts:
        hasConflictsSelected && state.confirmOverwriteConflicts,
    });
    releaseLock();
    const affectedPaths = collectAffectedRestorePaths(
      preview,
      state.selectedPaths,
      result.restoredPaths,
    );
    useWorkbenchSyncStore.getState().notifyCheckpointMutation({
      executionRoot: request.executionRoot,
      affectedPaths,
    });
    if (rt.sessionGen !== expectedSessionGen) {
      return null;
    }
    rt.set({ submitting: false });
    rt.get().closeDialog();
    return result;
  } catch (error) {
    releaseLock();
    if (rt.sessionGen !== expectedSessionGen) {
      return null;
    }
    const parsed = parseCheckpointError(error);
    if (parsed.isConflictConfirmationRequired) {
      rt.set(createToctouConflictResetPatch());
      await loadRestorePreview(rt, request.scope);
      return null;
    }
    rt.set({ submitting: false, submitError: parsed });
    return null;
  } finally {
    releaseLock();
  }
}

// Creates an isolated checkpoint restore dialog store backed by the shared restore session controller.
export function createCheckpointRestoreDialogStore() {
  return createStore<CheckpointRestoreDialogState>((set, get) => {
    const rt: RestoreDialogRuntime = {
      set,
      get,
      sessionGen: 0,
      lockTokens: new Map(),
      seq: { previewGen: 0, diffGen: 0 },
      isOpen: (state) => state.open,
      getTarget: (state) =>
        state.request
          ? {
              threadId: state.request.threadId,
              turnId: state.request.turnId,
              scope: state.request.scope,
            }
          : null,
      applyScope: (scope) => {
        const request = get().request;
        if (!request) return;
        set({ request: { ...request, scope } });
      },
    };

    return {
      ...INITIAL_STATE,
      openDialog: (input) => {
        rt.sessionGen += 1;
        rt.seq.previewGen += 1;
        rt.seq.diffGen += 1;
        set({
          open: true,
          request: {
            threadId: input.threadId,
            turnId: input.turnId,
            checkpoint: input.checkpoint,
            executionRoot: input.executionRoot,
            scope: input.scope ?? "turn",
          },
          ...INITIAL_RESTORE_SESSION_STATE,
        });
      },
      closeDialog: () => {
        rt.sessionGen += 1;
        rt.seq.previewGen += 1;
        rt.seq.diffGen += 1;
        set({ open: false, request: null, ...INITIAL_RESTORE_SESSION_STATE });
      },
      requestClose: () => {
        if (get().submitting) return;
        get().closeDialog();
      },
      acquireRestoreLock: (target) => {
        const rootKey = toRestoreLockKey(target.executionRoot);
        const currentLocks = get().activeRestoreLocksByRoot;
        if (rootKey === UNSCOPED_RESTORE_LOCK_KEY) {
          if (Object.keys(currentLocks).length > 0) return null;
        } else if (
          UNSCOPED_RESTORE_LOCK_KEY in currentLocks ||
          rootKey in currentLocks
        ) {
          return null;
        }
        const token = Symbol("checkpoint-restore-lock");
        rt.lockTokens.set(token, rootKey);
        const nextLocks: Record<string, ActiveCheckpointRestoreLock> = {
          ...currentLocks,
          [rootKey]: {
            threadId: target.threadId,
            turnId: target.turnId,
            executionRoot: target.executionRoot ?? null,
            rootKey,
          },
        };
        set(summarizeRestoreLocks(nextLocks));
        return token;
      },
      releaseRestoreLock: (token) => {
        const rootKey = rt.lockTokens.get(token);
        if (!rootKey) return;
        rt.lockTokens.delete(token);
        const currentLocks = get().activeRestoreLocksByRoot;
        if (!(rootKey in currentLocks)) return;
        const nextLocks = { ...currentLocks };
        delete nextLocks[rootKey];
        set(summarizeRestoreLocks(nextLocks));
      },
      loadPreview: (scopeOverride) => loadRestorePreview(rt, scopeOverride),
      ...createRestoreSelectionAndDiffActions(rt),
      submitRestore: () => runSubmitRestore(rt),
      reset: () => {
        rt.sessionGen += 1;
        rt.seq.previewGen += 1;
        rt.seq.diffGen += 1;
        rt.lockTokens.clear();
        set({ ...INITIAL_STATE });
      },
    };
  });
}

/** Singleton checkpoint restore dialog store shared between timeline cards and the modal host. */
export const checkpointRestoreDialogStore =
  createCheckpointRestoreDialogStore();

const checkpointRestoreDialogStoreLiveView = {
  ...checkpointRestoreDialogStore,
  getInitialState: checkpointRestoreDialogStore.getState,
};

// React selector hook bound to the shared singleton `checkpointRestoreDialogStore`.
export function useCheckpointRestoreDialogStore<T>(
  selector: (state: CheckpointRestoreDialogState) => T,
): T {
  return useStore(checkpointRestoreDialogStoreLiveView, selector);
}

// Opens the host-mounted checkpoint restore dialog for one turn checkpoint.
export function openCheckpointRestoreDialog(
  input: OpenCheckpointRestoreDialogInput,
): void {
  checkpointRestoreDialogStore.getState().openDialog(input);
}
