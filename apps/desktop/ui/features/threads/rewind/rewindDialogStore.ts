/**
 * Headless Zustand store coordinating the unified non-destructive rewind dialog:
 * mode switching (`conversation_and_files` / `conversation_only` / `files_only`),
 * Git destination selection (`current_root` / `new_worktree`), embedded cumulative
 * checkpoint preview + TOCTOU re-verification, safe execution via `rewindThread` or
 * `restoreCheckpoint`, child-thread composer hydration scheduling, and `"Load prompt only"`.
 */

import type {
  CheckpointDiffMode,
  CheckpointDiffResult,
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
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  getCheckpointDiff,
  previewCheckpointRestore,
  restoreCheckpoint,
  rewindThread,
} from "@/agent/client";
import {
  buildInlineDiffCacheKey,
  checkpointRestoreDialogStore,
} from "@/features/threads/checkpoints/checkpointRestoreDialogStore";
import {
  createDefaultRestoreSelection,
  type ParsedCheckpointError,
  parseCheckpointError,
  requiresConflictOverwriteConfirmation,
  setSafeFilesSelection,
  toggleRestoreFileSelection,
} from "@/features/threads/checkpoints/checkpointRestoreModel";
import {
  type EditAndResendSource,
  scheduleChildThreadComposerHydration,
} from "@/features/threads/submission/editAndResend";
import { extractErrorMessage } from "@/i18n";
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

const MAX_INLINE_DIFF_CACHE_ENTRIES = 24;
const EMPTY_SELECTED_PATHS: ReadonlySet<string> = new Set();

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

export interface RewindDialogDataState {
  open: boolean;
  request: OpenRewindDialogInput | null;
  availability: RewindAvailability | null;
  mode: RewindMode;
  target: ForkThreadTarget;
  scope: CheckpointRestoreScope;
  preview: CheckpointRestorePreview | null;
  previewLoading: boolean;
  previewError: ParsedCheckpointError | null;
  selectedPaths: ReadonlySet<string>;
  confirmOverwriteConflicts: boolean;
  submitting: boolean;
  submitError: ParsedCheckpointError | null;
  toctouRefreshed: boolean;
  expandedDiffPath: string | null;
  inlineDiffMode: CheckpointDiffMode;
  inlineDiffCache: Record<string, CheckpointDiffResult>;
  inlineDiffOrder: string[];
  inlineDiffLoading: boolean;
  inlineDiffError: string | null;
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

interface StoreSeqCounters {
  previewSeq: number;
  inlineDiffSeq: number;
}

type SetState = StoreApi<RewindDialogState>["setState"];
type GetState = StoreApi<RewindDialogState>["getState"];

const INITIAL_SESSION_STATE = {
  preview: null as CheckpointRestorePreview | null,
  previewLoading: false,
  previewError: null as ParsedCheckpointError | null,
  selectedPaths: EMPTY_SELECTED_PATHS,
  confirmOverwriteConflicts: false,
  submitting: false,
  submitError: null as ParsedCheckpointError | null,
  toctouRefreshed: false,
  expandedDiffPath: null as string | null,
  inlineDiffMode: "restore_preview" as CheckpointDiffMode,
  inlineDiffCache: {} as Record<string, CheckpointDiffResult>,
  inlineDiffOrder: [] as string[],
  inlineDiffLoading: false,
  inlineDiffError: null as string | null,
};

const INITIAL_STATE: RewindDialogDataState = {
  open: false,
  request: null,
  availability: null,
  mode: "conversation_only",
  target: "current_root",
  scope: "cumulative",
  ...INITIAL_SESSION_STATE,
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

// Fetches one inline file diff with LRU caching and stale-request cancellation.
async function fetchInlineDiffEntry(
  set: SetState,
  get: GetState,
  seqCounters: StoreSeqCounters,
  filePath: string,
  mode: CheckpointDiffMode,
): Promise<void> {
  const { request, availability, scope, inlineDiffCache } = get();
  const cp = availability?.restorableCheckpoint;
  if (!request || !cp) return;
  const cacheKey = buildInlineDiffCacheKey(scope, mode, filePath);
  if (inlineDiffCache[cacheKey]) {
    set({ inlineDiffLoading: false, inlineDiffError: null });
    return;
  }
  const seq = ++seqCounters.inlineDiffSeq;
  set({ inlineDiffLoading: true, inlineDiffError: null });
  try {
    const result = await getCheckpointDiff({
      threadId: request.thread.id,
      turnId: cp.turnId,
      mode,
      scope,
      path: filePath,
    });
    if (
      seq !== seqCounters.inlineDiffSeq ||
      !get().open ||
      get().expandedDiffPath !== filePath ||
      get().inlineDiffMode !== mode ||
      get().scope !== scope
    ) {
      return;
    }
    const nextOrder = [
      ...get().inlineDiffOrder.filter((key) => key !== cacheKey),
      cacheKey,
    ];
    const nextRecord: Record<string, CheckpointDiffResult> = {
      ...get().inlineDiffCache,
      [cacheKey]: result,
    };
    while (nextOrder.length > MAX_INLINE_DIFF_CACHE_ENTRIES) {
      const evicted = nextOrder.shift();
      if (evicted) delete nextRecord[evicted];
    }
    set({
      inlineDiffCache: nextRecord,
      inlineDiffOrder: nextOrder,
      inlineDiffLoading: false,
      inlineDiffError: null,
    });
  } catch (error) {
    if (seq !== seqCounters.inlineDiffSeq || !get().open) return;
    set({
      inlineDiffLoading: false,
      inlineDiffError: extractErrorMessage(error) ?? String(error),
    });
  }
}

// Builds preview loading and file selection actions for `createRewindDialogStore`.
function createPreviewActions(
  set: SetState,
  get: GetState,
  seqCounters: StoreSeqCounters,
) {
  return {
    async setScope(scope: CheckpointRestoreScope) {
      if (get().submitting || get().scope === scope) return;
      set({ scope, toctouRefreshed: false, submitError: null });
      await get().loadPreview(scope);
    },

    async loadPreview(scopeOverride?: CheckpointRestoreScope) {
      const { request, availability } = get();
      const cp = availability?.restorableCheckpoint;
      if (!request || !cp) return null;
      const scope = scopeOverride ?? get().scope;
      const seq = ++seqCounters.previewSeq;
      set({
        scope,
        previewLoading: true,
        previewError: null,
        submitError: null,
      });
      try {
        const preview = await previewCheckpointRestore({
          threadId: request.thread.id,
          turnId: cp.turnId,
          scope,
        });
        if (seq !== seqCounters.previewSeq || !get().open) return null;
        set({
          preview,
          previewLoading: false,
          previewError: null,
          selectedPaths: createDefaultRestoreSelection(preview.files),
          confirmOverwriteConflicts: false,
        });
        return preview;
      } catch (error) {
        if (seq !== seqCounters.previewSeq || !get().open) return null;
        set({
          previewLoading: false,
          previewError: parseCheckpointError(error),
        });
        return null;
      }
    },

    toggleFileSelection(path: string) {
      const { preview, selectedPaths, submitting } = get();
      if (!preview || submitting) return;
      const nextSelected = toggleRestoreFileSelection(
        preview.files,
        selectedPaths,
        path,
      );
      const stillHasConflicts = requiresConflictOverwriteConfirmation(
        preview.files,
        nextSelected,
      );
      set({
        selectedPaths: nextSelected,
        confirmOverwriteConflicts: stillHasConflicts
          ? get().confirmOverwriteConflicts
          : false,
        submitError: null,
      });
    },

    setAllSafeSelected(checked: boolean) {
      const { preview, selectedPaths, submitting } = get();
      if (!preview || submitting) return;
      set({
        selectedPaths: setSafeFilesSelection(
          preview.files,
          selectedPaths,
          checked,
        ),
        submitError: null,
      });
    },

    setConfirmOverwriteConflicts(confirmed: boolean) {
      if (get().submitting) return;
      set({ confirmOverwriteConflicts: confirmed, submitError: null });
    },
  };
}

// Builds inline diff expansion and mode toggle actions for `createRewindDialogStore`.
function createInlineDiffActions(
  set: SetState,
  get: GetState,
  seqCounters: StoreSeqCounters,
) {
  return {
    async toggleExpandedDiffPath(path: string) {
      if (get().expandedDiffPath === path) {
        seqCounters.inlineDiffSeq += 1;
        set({
          expandedDiffPath: null,
          inlineDiffLoading: false,
          inlineDiffError: null,
        });
        return;
      }
      set({ expandedDiffPath: path, inlineDiffError: null });
      await fetchInlineDiffEntry(
        set,
        get,
        seqCounters,
        path,
        get().inlineDiffMode,
      );
    },

    async setInlineDiffMode(mode: CheckpointDiffMode) {
      set({ inlineDiffMode: mode, inlineDiffError: null });
      const expanded = get().expandedDiffPath;
      if (expanded) {
        await fetchInlineDiffEntry(set, get, seqCounters, expanded, mode);
      }
    },

    async retryInlineDiff() {
      const expanded = get().expandedDiffPath;
      if (!expanded) return;
      await fetchInlineDiffEntry(
        set,
        get,
        seqCounters,
        expanded,
        get().inlineDiffMode,
      );
    },
  };
}

// Executes the selected rewind mode (`files_only`, `conversation_only`, or `conversation_and_files`).
async function executeRewindSubmit(
  set: SetState,
  get: GetState,
  queryClient: QueryClient,
): Promise<RewindDialogSubmitOutcome | null> {
  const state = get();
  const { request, availability, mode, target, scope, preview } = state;
  if (!request || !availability) return null;
  if (
    !canSubmitRewind({
      mode,
      availability,
      preview,
      selectedPaths: state.selectedPaths,
      confirmOverwriteConflicts: state.confirmOverwriteConflicts,
      submitting: state.submitting,
      previewLoading: state.previewLoading,
    })
  ) {
    return null;
  }

  const cp = availability.restorableCheckpoint;
  const involvesFiles = mode !== "conversation_only";
  set({ submitting: true, submitError: null, toctouRefreshed: false });
  if (involvesFiles && cp) {
    checkpointRestoreDialogStore.getState().setRestoreInProgress(true, {
      threadId: request.thread.id,
      turnId: cp.turnId,
    });
  }

  try {
    if (mode === "files_only") {
      if (!cp || !preview) return null;
      const restoreResult = await restoreCheckpoint({
        threadId: request.thread.id,
        turnId: cp.turnId,
        scope,
        selectedPaths: [...state.selectedPaths],
        allowOverwriteConflicts:
          requiresConflictOverwriteConfirmation(
            preview.files,
            state.selectedPaths,
          ) && state.confirmOverwriteConflicts,
      });
      syncRestoredExecutionRoot(
        request.executionRoot,
        restoreResult.restoredPaths,
      );
      get().closeDialog();
      return { kind: "restored_files_only", restoreResult };
    }

    const checkpointPayload =
      mode === "conversation_and_files" && cp && preview
        ? {
            checkpointTurnId: cp.turnId,
            scope,
            selectedPaths: [...state.selectedPaths],
            allowOverwriteConflicts:
              requiresConflictOverwriteConfirmation(
                preview.files,
                state.selectedPaths,
              ) && state.confirmOverwriteConflicts,
          }
        : null;

    const rewindResult = await rewindThread({
      sourceThreadId: request.thread.id,
      targetTurnId: request.targetTurnId,
      mode,
      target: availability.isGitRepo ? target : "current_root",
      checkpoint: checkpointPayload,
      worktreeStartHead: null,
      worktreeBranchName: null,
      title: null,
    });

    if (mode === "conversation_and_files" && !rewindResult.createdWorktree) {
      syncRestoredExecutionRoot(
        request.executionRoot,
        rewindResult.restoreResult?.restoredPaths ?? [...state.selectedPaths],
      );
    }
    activateRewoundChildThread(
      rewindResult,
      request.targetTurnSource,
      queryClient,
    );
    get().closeDialog();
    return { kind: "rewound", rewindResult };
  } catch (error) {
    const parsed = parseCheckpointError(error);
    if (parsed.isConflictConfirmationRequired && involvesFiles) {
      set({ submitting: false, toctouRefreshed: true });
      await get().loadPreview(scope);
      return null;
    }
    set({ submitting: false, submitError: parsed });
    return null;
  } finally {
    if (involvesFiles) {
      checkpointRestoreDialogStore.getState().setRestoreInProgress(false);
    }
  }
}

// Creates a headless Zustand store instance for the unified rewind dialog (testable in isolation).
export function createRewindDialogStore() {
  const seqCounters: StoreSeqCounters = { previewSeq: 0, inlineDiffSeq: 0 };

  return createStore<RewindDialogState>()((set, get) => ({
    ...INITIAL_STATE,

    openDialog(input) {
      seqCounters.previewSeq += 1;
      seqCounters.inlineDiffSeq += 1;
      const restoreInProgress =
        checkpointRestoreDialogStore.getState().restoreInProgress;
      const availability = evaluateRewindAvailability({
        ...input,
        restoreInProgress,
      });
      const initialScope: CheckpointRestoreScope =
        input.entryPoint === "checkpoint" &&
        availability.defaultMode === "files_only"
          ? "turn"
          : "cumulative";

      set({
        ...INITIAL_SESSION_STATE,
        open: true,
        request: input,
        availability,
        mode: availability.defaultMode,
        target: "current_root",
        scope: initialScope,
      });
    },

    closeDialog() {
      seqCounters.previewSeq += 1;
      seqCounters.inlineDiffSeq += 1;
      set({ ...INITIAL_STATE });
    },

    requestClose() {
      if (get().submitting) return;
      get().closeDialog();
    },

    setMode(mode) {
      if (get().submitting) return;
      const availability = get().availability;
      if (!availability) return;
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
        mode === "conversation_and_files" ? "cumulative" : get().scope;
      const needsPreview =
        mode !== "conversation_only" &&
        (get().preview === null || nextScope !== get().scope);
      set({
        mode,
        scope: nextScope,
        submitError: null,
        toctouRefreshed: false,
      });
      if (needsPreview) {
        void get().loadPreview(nextScope);
      }
    },

    setTarget(target) {
      if (get().submitting) return;
      set({ target, submitError: null });
    },

    ...createPreviewActions(set, get, seqCounters),
    ...createInlineDiffActions(set, get, seqCounters),

    loadPromptOnly() {
      const { request, submitting } = get();
      if (!request || submitting) return;
      const callback = request.onLoadPromptOnly;
      const source = request.targetTurnSource;
      get().closeDialog();
      callback?.(source);
    },

    submitRewind(queryClient = appQueryClient) {
      return executeRewindSubmit(set, get, queryClient);
    },

    reset() {
      seqCounters.previewSeq += 1;
      seqCounters.inlineDiffSeq += 1;
      set({ ...INITIAL_STATE });
    },
  }));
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
