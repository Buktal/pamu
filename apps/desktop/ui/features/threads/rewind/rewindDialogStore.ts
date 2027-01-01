/**
 * Headless Zustand store coordinating the unified non-destructive rewind dialog:
 * mode switching (`conversation_and_files` / `conversation_only` / `files_only`),
 * Git destination selection (`current_root` / `new_worktree`), embedded cumulative
 * checkpoint preview + TOCTOU re-verification via the shared restore session controller,
 * owned current-root locking, safe execution via `rewindThread` or `restoreCheckpoint`,
 * child-thread composer hydration scheduling, and `"Load prompt only"`.
 */

import type {
  CheckpointDiffMode,
  CheckpointRestorePreview,
  CheckpointRestoreScope,
  ForkThreadTarget,
  ProviderCapabilities,
  RestoreCheckpointResult,
  RewindThreadResult,
  Thread,
  Turn,
  Workspace,
} from "@pamu/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { restoreCheckpoint, rewindThread } from "@/agent/client";
import { checkpointRestoreDialogStore } from "@/features/threads/checkpoints/checkpointRestoreDialogStore";
import {
  hasLaterRestorableCheckpoint,
  parseCheckpointError,
  requiresConflictOverwriteConfirmation,
} from "@/features/threads/checkpoints/checkpointRestoreModel";
import {
  collectAffectedRestorePaths,
  createInlineDiffResetPatch,
  createRestoreSelectionAndDiffActions,
  createToctouConflictResetPatch,
  INITIAL_RESTORE_SESSION_STATE,
  loadRestorePreview,
  type RestoreSessionAdapter,
  type RestoreSessionDataState,
} from "@/features/threads/checkpoints/restoreSessionController";
import {
  type EditAndResendSource,
  scheduleChildThreadComposerHydration,
} from "@/features/threads/submission/editAndResend";
import i18n from "@/i18n";
import { appQueryClient } from "@/lib/queryClient";
import {
  THREADS_QUERY_KEY,
  useNavigationStore,
  useWorkbenchSyncStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";
import {
  canSubmitRewind,
  evaluateRewindAvailability,
  type RewindAvailability,
  type RewindEntryPoint,
  type RewindMode,
} from "./rewindModel";

export interface OpenRewindDialogInput {
  thread: Thread;
  turns: readonly Turn[];
  targetTurnId: string;
  targetTurnSource: EditAndResendSource;
  workspace: Workspace | null;
  executionRoot: string;
  liveCapabilities: ProviderCapabilities | null;
  hasActiveWork: boolean;
  hasActiveCompaction?: boolean;
  hasPendingInteraction?: boolean;
  availableInstanceIds?: ReadonlySet<string>;
  entryPoint?: RewindEntryPoint;
  onLoadPromptOnly?: (source: EditAndResendSource) => void;
}

export interface RewindDialogDataState extends RestoreSessionDataState {
  open: boolean;
  request: OpenRewindDialogInput | null;
  availability: RewindAvailability | null;
  mode: RewindMode;
  target: ForkThreadTarget;
  scope: CheckpointRestoreScope;
}

export interface RewindDialogSubmitOutcome {
  kind: "rewound" | "restored_files_only";
  rewindResult?: RewindThreadResult;
  restoreResult?: RestoreCheckpointResult;
}

export interface RewindDialogState extends RewindDialogDataState {
  openDialog: (input: OpenRewindDialogInput) => void;
  closeDialog: () => void;
  requestClose: () => void;
  setMode: (mode: RewindMode) => void;
  setTarget: (target: ForkThreadTarget) => void;
  setScope: (scope: CheckpointRestoreScope) => Promise<void>;
  loadPreview: (
    scopeOverride?: CheckpointRestoreScope,
  ) => Promise<CheckpointRestorePreview | null>;
  toggleFileSelection: (path: string) => void;
  setAllSafeSelected: (checked: boolean) => void;
  setConfirmOverwriteConflicts: (confirmed: boolean) => void;
  toggleExpandedDiffPath: (path: string) => Promise<void>;
  setInlineDiffMode: (mode: CheckpointDiffMode) => Promise<void>;
  retryInlineDiff: () => Promise<void>;
  loadPromptOnly: () => void;
  submitRewind: (
    queryClient?: QueryClient,
  ) => Promise<RewindDialogSubmitOutcome | null>;
  reset: () => void;
}

const INITIAL_STATE: RewindDialogDataState = {
  open: false,
  request: null,
  availability: null,
  mode: "conversation_only",
  target: "current_root",
  scope: "cumulative",
  ...INITIAL_RESTORE_SESSION_STATE,
};

// Upserts a newly rewound child thread into the flat threads query cache and activates it.
function activateRewoundChildThread(
  result: RewindThreadResult,
  targetTurnSource: EditAndResendSource,
  queryClient: QueryClient,
): void {
  scheduleChildThreadComposerHydration(result.thread.id, {
    source: targetTurnSource,
    stagedAttachments: result.stagedAttachments,
    skippedAttachmentCount: result.skippedAttachmentCount,
  });

  queryClient.setQueryData<Thread[]>(THREADS_QUERY_KEY, (current) => {
    const existing = current ?? [];
    const filtered = existing.filter((entry) => entry.id !== result.thread.id);
    return [result.thread, ...filtered];
  });

  const invalidations: Array<Promise<void>> = [
    queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
  ];
  if (result.createdWorktree) {
    invalidations.push(
      queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
    );
  }
  void Promise.all(invalidations);

  useNavigationStore
    .getState()
    .selectThread(result.thread.id, result.thread.workspaceId);

  if (
    result.thread.workspaceId &&
    result.createdWorktree &&
    result.worktreeBootstrap &&
    result.thread.worktreePath
  ) {
    const workspaceId = result.thread.workspaceId;
    const workspaces =
      queryClient.getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY);
    const workspaceName =
      workspaces?.find((ws) => ws.id === workspaceId)?.name ??
      result.thread.workspace.split(/[\\/]/).filter(Boolean).pop() ??
      workspaceId;
    useWorkbenchSyncStore.getState().requestWorktreeBootstrap({
      threadId: result.thread.id,
      workspaceId,
      workspaceName,
      worktreePath: result.thread.worktreePath,
      bootstrap: result.worktreeBootstrap,
    });
  }
}

// Notifies workbench stores after files are restored in-place on `executionRoot`.
function syncRestoredExecutionRoot(
  executionRoot: string,
  affectedPaths: string[],
): void {
  useWorkbenchSyncStore.getState().notifyCheckpointMutation({
    executionRoot,
    affectedPaths,
  });
}

// Dispatches either file-only restore or thread rewind RPC and syncs resulting workbench state.
async function dispatchRewindAction(
  state: RewindDialogState,
  resolvedTarget: ForkThreadTarget,
  queryClient: QueryClient,
): Promise<RewindDialogSubmitOutcome | null> {
  const { request, availability, mode, scope, preview } = state;
  if (!request || !availability) return null;
  const cp = availability.restorableCheckpoint;
  const allowOverwrite =
    preview !== null &&
    requiresConflictOverwriteConfirmation(preview.files, state.selectedPaths) &&
    state.confirmOverwriteConflicts;

  const selectedList = preview
    ? preview.files
        .filter((file) => state.selectedPaths.has(file.path))
        .map((file) => file.path)
    : [];

  if (mode === "files_only") {
    if (!cp || !preview) return null;
    const restoreResult = await restoreCheckpoint({
      threadId: request.thread.id,
      turnId: cp.turnId,
      scope,
      selectedPaths: selectedList,
      allowOverwriteConflicts: allowOverwrite,
    });
    syncRestoredExecutionRoot(
      request.executionRoot,
      collectAffectedRestorePaths(
        preview,
        state.selectedPaths,
        restoreResult.restoredPaths,
      ),
    );
    return { kind: "restored_files_only", restoreResult };
  }

  const checkpointPayload =
    mode === "conversation_and_files" && cp && preview
      ? {
          checkpointTurnId: cp.turnId,
          scope,
          selectedPaths: selectedList,
          allowOverwriteConflicts: allowOverwrite,
        }
      : null;

  const rewindResult = await rewindThread({
    sourceThreadId: request.thread.id,
    targetTurnId: request.targetTurnId,
    mode,
    target: resolvedTarget,
    checkpoint: checkpointPayload,
    worktreeStartHead: null,
    worktreeBranchName: null,
    title: null,
  });

  if (
    mode === "conversation_and_files" &&
    !rewindResult.createdWorktree &&
    preview
  ) {
    const restored = rewindResult.restoreResult?.restoredPaths ?? selectedList;
    syncRestoredExecutionRoot(
      request.executionRoot,
      collectAffectedRestorePaths(preview, state.selectedPaths, restored),
    );
  }
  activateRewoundChildThread(
    rewindResult,
    request.targetTurnSource,
    queryClient,
  );
  return { kind: "rewound", rewindResult };
}

interface RewindDialogRuntime extends RestoreSessionAdapter<RewindDialogState> {
  sessionGen: number;
}

// Computes live availability respecting external restore locks while excluding self-submission.
function resolveLiveRewindAvailability(
  state: RewindDialogState,
): RewindAvailability | null {
  if (!state.request) return state.availability;
  const externalRestoreInProgress =
    checkpointRestoreDialogStore.getState().restoreInProgress &&
    !state.submitting;
  return evaluateRewindAvailability({
    ...state.request,
    restoreInProgress: externalRestoreInProgress,
  });
}

// Executes the selected rewind mode with owned current-root locking, sessionGen guard, and safe TOCTOU reset.
async function executeRewindSubmit(
  rt: RewindDialogRuntime,
  queryClient: QueryClient,
): Promise<RewindDialogSubmitOutcome | null> {
  const state = rt.get();
  const availability = resolveLiveRewindAvailability(state);
  const { request, mode, target, scope } = state;
  if (!request || !availability) return null;
  if (
    !canSubmitRewind({
      mode,
      target,
      availability,
      preview: state.preview,
      selectedPaths: state.selectedPaths,
      confirmOverwriteConflicts: state.confirmOverwriteConflicts,
      submitting: state.submitting,
      previewLoading: state.previewLoading,
      scope: state.scope,
      previewError: state.previewError,
    })
  ) {
    return null;
  }

  const cp = availability.restorableCheckpoint;
  const involvesFiles = mode !== "conversation_only";
  const resolvedTarget: ForkThreadTarget = availability.isGitRepo
    ? target
    : "current_root";
  const mutatesCurrentRoot =
    mode === "files_only" ||
    (mode === "conversation_and_files" && resolvedTarget === "current_root");

  let lockToken: symbol | null = null;
  if (mutatesCurrentRoot && cp) {
    lockToken = checkpointRestoreDialogStore.getState().acquireRestoreLock({
      threadId: request.thread.id,
      turnId: cp.turnId,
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
  }
  const releaseLock = () => {
    if (!lockToken) return;
    const token = lockToken;
    lockToken = null;
    checkpointRestoreDialogStore.getState().releaseRestoreLock(token);
  };

  const expectedSessionGen = rt.sessionGen;
  rt.set({ submitting: true, submitError: null, toctouRefreshed: false });

  try {
    const outcome = await dispatchRewindAction(
      state,
      resolvedTarget,
      queryClient,
    );
    releaseLock();
    if (rt.sessionGen !== expectedSessionGen) return null;
    rt.set({ submitting: false });
    if (outcome) rt.get().closeDialog();
    return outcome;
  } catch (error) {
    releaseLock();
    if (rt.sessionGen !== expectedSessionGen) return null;
    const parsed = parseCheckpointError(error);
    if (parsed.isConflictConfirmationRequired && involvesFiles) {
      rt.set(createToctouConflictResetPatch());
      await loadRestorePreview(rt, scope);
      return null;
    }
    rt.set({ submitting: false, submitError: parsed });
    return null;
  } finally {
    releaseLock();
  }
}

// Transitions rewind mode while clearing stale preview/selection whenever the effective scope changes.
function applyRewindModeChange(
  adapter: RewindDialogRuntime,
  mode: RewindMode,
): void {
  const state = adapter.get();
  const availability = resolveLiveRewindAvailability(state);
  const { submitting, scope: prevScope, preview, target } = state;
  if (submitting || !availability) return;
  if (
    mode === "conversation_and_files" &&
    !availability.conversationAndFilesAllowed
  ) {
    return;
  }
  if (mode === "conversation_only" && !availability.conversationAllowed) {
    return;
  }
  if (mode === "files_only" && !availability.filesAllowed) return;
  const nextScope: CheckpointRestoreScope =
    mode === "conversation_and_files" ? "cumulative" : prevScope;
  const nextTarget: ForkThreadTarget =
    mode === "conversation_and_files" &&
    availability.filesUnavailableReason === "restore_in_progress" &&
    availability.isGitRepo
      ? "new_worktree"
      : target;
  const scopeChanged = nextScope !== prevScope;
  const needsPreview =
    mode !== "conversation_only" && (preview === null || scopeChanged);
  if (scopeChanged) {
    adapter.seq.diffGen += 1;
  }
  adapter.set({
    availability,
    mode,
    target: nextTarget,
    scope: nextScope,
    submitError: null,
    toctouRefreshed: false,
    ...(scopeChanged
      ? {
          preview: null,
          selectedPaths: INITIAL_RESTORE_SESSION_STATE.selectedPaths,
          confirmOverwriteConflicts: false,
          ...createInlineDiffResetPatch(),
        }
      : {}),
  });
  if (needsPreview) {
    void loadRestorePreview(adapter, nextScope);
  }
}

// Creates a headless Zustand store instance for the unified rewind dialog (testable in isolation).
export function createRewindDialogStore() {
  return createStore<RewindDialogState>()((set, get) => {
    const adapter: RewindDialogRuntime = {
      set,
      get,
      sessionGen: 0,
      seq: { previewGen: 0, diffGen: 0 },
      isOpen: (state) => state.open,
      getTarget: (state) => {
        const cp = state.availability?.restorableCheckpoint;
        if (!state.request || !cp) return null;
        return {
          threadId: state.request.thread.id,
          turnId: cp.turnId,
          scope: state.scope,
        };
      },
      applyScope: (scope) => set({ scope }),
    };

    return {
      ...INITIAL_STATE,

      openDialog(input) {
        adapter.sessionGen += 1;
        adapter.seq.previewGen += 1;
        adapter.seq.diffGen += 1;
        const restoreInProgress =
          checkpointRestoreDialogStore.getState().restoreInProgress;
        const availability = evaluateRewindAvailability({
          ...input,
          restoreInProgress,
        });
        const cumulativeAvailable = availability.restorableCheckpoint
          ? hasLaterRestorableCheckpoint(
              input.turns,
              availability.restorableCheckpoint.turnId,
              input.executionRoot,
            )
          : false;
        const initialScope: CheckpointRestoreScope =
          availability.defaultMode === "files_only" &&
          (input.entryPoint === "checkpoint" || !cumulativeAvailable)
            ? "turn"
            : "cumulative";

        const initialTarget: ForkThreadTarget =
          availability.defaultMode === "conversation_and_files" &&
          availability.filesUnavailableReason === "restore_in_progress" &&
          availability.isGitRepo
            ? "new_worktree"
            : "current_root";

        set({
          ...INITIAL_RESTORE_SESSION_STATE,
          open: true,
          request: input,
          availability,
          mode: availability.defaultMode,
          target: initialTarget,
          scope: initialScope,
        });
      },

      closeDialog() {
        adapter.sessionGen += 1;
        adapter.seq.previewGen += 1;
        adapter.seq.diffGen += 1;
        set({ ...INITIAL_STATE });
      },

      requestClose() {
        if (get().submitting) return;
        get().closeDialog();
      },

      setMode: (mode) => applyRewindModeChange(adapter, mode),

      setTarget(target) {
        if (get().submitting) return;
        set({ target, submitError: null });
      },

      loadPreview: (scopeOverride) =>
        loadRestorePreview(adapter, scopeOverride),
      ...createRestoreSelectionAndDiffActions(adapter),

      loadPromptOnly() {
        const { request, submitting } = get();
        if (!request || submitting) return;
        const callback = request.onLoadPromptOnly;
        const source = request.targetTurnSource;
        get().closeDialog();
        callback?.(source);
      },

      submitRewind(queryClient = appQueryClient) {
        return executeRewindSubmit(adapter, queryClient);
      },

      reset() {
        adapter.sessionGen += 1;
        adapter.seq.previewGen += 1;
        adapter.seq.diffGen += 1;
        set({ ...INITIAL_STATE });
      },
    };
  });
}

export const rewindDialogStore = createRewindDialogStore();

const rewindDialogStoreLiveView = {
  ...rewindDialogStore,
  getInitialState: rewindDialogStore.getState,
};

// React selector hook bound to the shared singleton `rewindDialogStore`.
export function useRewindDialogStore<T>(
  selector: (state: RewindDialogState) => T,
): T {
  return useStore(rewindDialogStoreLiveView, selector);
}

// Opens the host-mounted unified rewind dialog for a user turn or checkpoint card.
export function openRewindDialog(input: OpenRewindDialogInput): void {
  rewindDialogStore.getState().openDialog(input);
}
