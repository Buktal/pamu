/**
 * Headless Zustand store coordinating the checkpoint restore preview dialog lifecycle,
 * `turn`/`cumulative` scope switching, per-file selection and overwrite-confirmation gating,
 * inline dual-mode diff caching, TOCTOU conflict re-verification, real-time workbench sync,
 * and the global in-flight restore lock shared with timeline cards and `isBlockingModalOpen()`.
 */
import type {
  CheckpointDiffMode,
  CheckpointDiffRequest,
  CheckpointDiffResult,
  CheckpointRestorePreview,
  CheckpointRestoreScope,
  PreviewCheckpointRestoreRequest,
  RestoreCheckpointRequest,
  RestoreCheckpointResult,
  TurnCheckpointSummary,
} from "@pamu/contracts";
import { useSyncExternalStore } from "react";
import { createStore } from "zustand/vanilla";
import {
  getCheckpointDiff,
  previewCheckpointRestore,
  restoreCheckpoint,
} from "@/agent/client";
import { extractErrorMessage } from "@/i18n";
import {
  canSubmitCheckpointRestore,
  createDefaultRestoreSelection,
  getSelectedUnsavedPaths,
  type ParsedCheckpointError,
  parseCheckpointError,
  requiresConflictOverwriteConfirmation,
  setSafeFilesSelection,
  toggleRestoreFileSelection,
} from "./checkpointRestoreModel";
import {
  collectDirtyPathsForExecutionRoot,
  syncWorkbenchAfterCheckpointMutation,
} from "./checkpointWorkbenchSync";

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

export interface CheckpointRestoreDialogDeps {
  collectDirtyPaths?: (executionRoot: string) => string[];
  previewCheckpointRestore?: (
    request: PreviewCheckpointRestoreRequest,
  ) => Promise<CheckpointRestorePreview>;
  restoreCheckpoint?: (
    request: RestoreCheckpointRequest,
  ) => Promise<RestoreCheckpointResult>;
  getCheckpointDiff?: (
    request: CheckpointDiffRequest,
  ) => Promise<CheckpointDiffResult>;
  syncWorkbench?: (params: {
    executionRoot: string;
    affectedPaths: readonly string[];
    overwrittenUnsavedPaths?: readonly string[];
  }) => Promise<void>;
}

export interface CheckpointRestoreDialogDataState {
  open: boolean;
  request: CheckpointRestoreDialogRequest | null;
  restoreInProgress: boolean;
  activeRestoreThreadId: string | null;
  activeRestoreTurnId: string | null;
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
  inlineDiffLoading: boolean;
  inlineDiffError: string | null;
}

export interface CheckpointRestoreDialogState
  extends CheckpointRestoreDialogDataState {
  openDialog: (input: OpenCheckpointRestoreDialogInput) => void;
  closeDialog: () => void;
  requestClose: () => void;
  setRestoreInProgress: (
    inProgress: boolean,
    target?: { threadId: string; turnId: string } | null,
  ) => void;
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

const EMPTY_SELECTED_PATHS: ReadonlySet<string> = new Set();

const INITIAL_DIALOG_SESSION_STATE = {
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
  inlineDiffLoading: false,
  inlineDiffError: null as string | null,
};

const INITIAL_STATE: CheckpointRestoreDialogDataState = {
  open: false,
  request: null,
  restoreInProgress: false,
  activeRestoreThreadId: null,
  activeRestoreTurnId: null,
  ...INITIAL_DIALOG_SESSION_STATE,
};

// Builds a cache key for one `(scope, mode, path)` inline diff entry.
export function buildInlineDiffCacheKey(
  scope: CheckpointRestoreScope,
  mode: CheckpointDiffMode,
  path: string,
): string {
  return `${scope}\0${mode}\0${path}`;
}

// Collects all restored paths plus any renamed source `oldPath` entries for workbench synchronization.
function collectAffectedRestorePaths(
  preview: CheckpointRestorePreview,
  selectedPaths: ReadonlySet<string>,
  restoredPaths: readonly string[],
): string[] {
  const affected: string[] = [...restoredPaths];
  const seen = new Set(restoredPaths);
  for (const file of preview.files) {
    if (!selectedPaths.has(file.path) || !file.oldPath) continue;
    if (!seen.has(file.oldPath)) {
      seen.add(file.oldPath);
      affected.push(file.oldPath);
    }
  }
  return affected;
}

// Creates an isolated checkpoint restore dialog store with optional injectable transport seams.
export function createCheckpointRestoreDialogStore(
  deps: CheckpointRestoreDialogDeps = {},
) {
  const collectDirtyPaths =
    deps.collectDirtyPaths ?? collectDirtyPathsForExecutionRoot;
  const fetchPreview =
    deps.previewCheckpointRestore ?? previewCheckpointRestore;
  const runRestore = deps.restoreCheckpoint ?? restoreCheckpoint;
  const fetchDiff = deps.getCheckpointDiff ?? getCheckpointDiff;
  const syncWorkbench =
    deps.syncWorkbench ?? syncWorkbenchAfterCheckpointMutation;

  let previewGen = 0;
  let diffGen = 0;

  return createStore<CheckpointRestoreDialogState>((set, get) => {
    // Fetches and caches one file's inline diff for `(scope, mode, path)` with stale-response cancellation.
    const loadInlineDiff = async (
      path: string,
      mode: CheckpointDiffMode,
      options?: { force?: boolean },
    ): Promise<void> => {
      const state = get();
      const request = state.request;
      if (!state.open || !request) return;

      const cacheKey = buildInlineDiffCacheKey(request.scope, mode, path);
      if (!options?.force && state.inlineDiffCache[cacheKey]) {
        set({ inlineDiffLoading: false, inlineDiffError: null });
        return;
      }

      const fileMeta = state.preview?.files.find((item) => item.path === path);
      if (fileMeta?.isBinary) {
        const binaryResult: CheckpointDiffResult = {
          threadId: request.threadId,
          turnId: request.turnId,
          mode,
          path,
          diff: "",
          truncated: false,
          totalBytes: 0,
        };
        set((prev) => ({
          inlineDiffLoading: false,
          inlineDiffError: null,
          inlineDiffCache: {
            ...prev.inlineDiffCache,
            [cacheKey]: binaryResult,
          },
        }));
        return;
      }

      diffGen += 1;
      const activeDiffGen = diffGen;
      set({ inlineDiffLoading: true, inlineDiffError: null });

      try {
        const result = await fetchDiff({
          threadId: request.threadId,
          turnId: request.turnId,
          mode,
          scope: request.scope,
          path,
        });
        if (
          diffGen !== activeDiffGen ||
          !get().open ||
          get().expandedDiffPath !== path ||
          get().inlineDiffMode !== mode ||
          get().request?.scope !== request.scope
        ) {
          return;
        }
        set((prev) => ({
          inlineDiffLoading: false,
          inlineDiffError: null,
          inlineDiffCache: { ...prev.inlineDiffCache, [cacheKey]: result },
        }));
      } catch (error) {
        if (diffGen !== activeDiffGen || !get().open) return;
        set({
          inlineDiffLoading: false,
          inlineDiffError: extractErrorMessage(error) ?? String(error),
        });
      }
    };

    // Loads restore preview classifications for the active request and scope with monotonic cancellation.
    const loadPreview = async (
      scopeOverride?: CheckpointRestoreScope,
    ): Promise<CheckpointRestorePreview | null> => {
      const request = get().request;
      if (!get().open || !request) return null;

      const scope = scopeOverride ?? request.scope;
      previewGen += 1;
      const activePreviewGen = previewGen;
      diffGen += 1;

      set({
        previewLoading: true,
        previewError: null,
      });

      try {
        const unsavedPaths = collectDirtyPaths(request.executionRoot);
        const preview = await fetchPreview({
          threadId: request.threadId,
          turnId: request.turnId,
          scope,
          unsavedPaths,
        });
        if (previewGen !== activePreviewGen || !get().open) {
          return null;
        }
        const selectedPaths = createDefaultRestoreSelection(preview.files);
        const previousExpanded = get().expandedDiffPath;
        const keepExpanded =
          previousExpanded !== null &&
          preview.files.some((file) => file.path === previousExpanded);

        set({
          preview,
          previewLoading: false,
          previewError: null,
          selectedPaths,
          confirmOverwriteConflicts: false,
          inlineDiffCache: {},
          inlineDiffLoading: false,
          inlineDiffError: null,
          expandedDiffPath: keepExpanded ? previousExpanded : null,
        });

        if (keepExpanded && previousExpanded) {
          void loadInlineDiff(previousExpanded, get().inlineDiffMode, {
            force: true,
          });
        }
        return preview;
      } catch (error) {
        if (previewGen !== activePreviewGen || !get().open) {
          return null;
        }
        set({
          previewLoading: false,
          previewError: parseCheckpointError(error),
        });
        return null;
      }
    };

    return {
      ...INITIAL_STATE,

      // Opens the restore preview dialog for a specific turn checkpoint with clean session defaults.
      openDialog: (input) => {
        previewGen += 1;
        diffGen += 1;
        set({
          open: true,
          request: {
            threadId: input.threadId,
            turnId: input.turnId,
            checkpoint: input.checkpoint,
            executionRoot: input.executionRoot,
            scope: input.scope ?? "turn",
          },
          ...INITIAL_DIALOG_SESSION_STATE,
        });
      },

      // Closes the restore dialog and clears transient preview state without altering an external restore lock.
      closeDialog: () => {
        previewGen += 1;
        diffGen += 1;
        set({
          open: false,
          request: null,
          ...INITIAL_DIALOG_SESSION_STATE,
        });
      },

      // Handles user-initiated close/dismiss actions while locking the dialog during active submission.
      requestClose: () => {
        if (get().submitting) return;
        get().closeDialog();
      },

      // Updates the global in-flight restore lock used to disable concurrent restore buttons.
      setRestoreInProgress: (inProgress, target = null) =>
        set({
          restoreInProgress: inProgress,
          activeRestoreThreadId: inProgress ? (target?.threadId ?? null) : null,
          activeRestoreTurnId: inProgress ? (target?.turnId ?? null) : null,
        }),

      loadPreview,

      // Switches between single-turn and cumulative restore scopes and refetches classifications cleanly.
      setScope: async (scope) => {
        const state = get();
        if (
          !state.request ||
          state.request.scope === scope ||
          state.submitting
        ) {
          return;
        }
        set({
          request: { ...state.request, scope },
          submitError: null,
          toctouRefreshed: false,
          confirmOverwriteConflicts: false,
          expandedDiffPath: null,
          inlineDiffCache: {},
          inlineDiffLoading: false,
          inlineDiffError: null,
        });
        await loadPreview(scope);
      },

      // Toggles one selectable file row and resets secondary overwrite confirmation when no conflicts stay checked.
      toggleFileSelection: (path) => {
        const state = get();
        if (!state.preview || state.submitting) return;
        const nextSelected = toggleRestoreFileSelection(
          state.preview.files,
          state.selectedPaths,
          path,
        );
        const stillNeedsConfirm = requiresConflictOverwriteConfirmation(
          state.preview.files,
          nextSelected,
        );
        set({
          selectedPaths: nextSelected,
          confirmOverwriteConflicts: stillNeedsConfirm
            ? state.confirmOverwriteConflicts
            : false,
          submitError: null,
        });
      },

      // Selects or clears every `safe` file without touching user-toggled conflict entries.
      setAllSafeSelected: (checked) => {
        const state = get();
        if (!state.preview || state.submitting) return;
        set({
          selectedPaths: setSafeFilesSelection(
            state.preview.files,
            state.selectedPaths,
            checked,
          ),
          submitError: null,
        });
      },

      // Records the user's explicit secondary overwrite confirmation for checked conflict paths.
      setConfirmOverwriteConflicts: (confirmed) => {
        if (get().submitting) return;
        set({ confirmOverwriteConflicts: confirmed, submitError: null });
      },

      // Expands or collapses one file row's inline diff inspector and lazily fetches its diff payload.
      toggleExpandedDiffPath: async (path) => {
        const state = get();
        if (state.expandedDiffPath === path) {
          diffGen += 1;
          set({
            expandedDiffPath: null,
            inlineDiffLoading: false,
            inlineDiffError: null,
          });
          return;
        }
        set({
          expandedDiffPath: path,
          inlineDiffError: null,
        });
        await loadInlineDiff(path, get().inlineDiffMode);
      },

      // Switches the inline diff mode between `restore_preview` (disk -> before) and `turn` (before -> after).
      setInlineDiffMode: async (mode) => {
        const state = get();
        if (state.inlineDiffMode === mode) return;
        set({ inlineDiffMode: mode, inlineDiffError: null });
        if (state.expandedDiffPath) {
          await loadInlineDiff(state.expandedDiffPath, mode);
        }
      },

      // Retries fetching the currently expanded file's inline diff after a transient failure.
      retryInlineDiff: async () => {
        const state = get();
        if (!state.expandedDiffPath) return;
        await loadInlineDiff(state.expandedDiffPath, state.inlineDiffMode, {
          force: true,
        });
      },

      // Submits the confirmed selective restore, handles TOCTOU refresh or inline errors, and syncs workbench state.
      submitRestore: async () => {
        const state = get();
        const request = state.request;
        const preview = state.preview;
        if (
          !request ||
          !preview ||
          !canSubmitCheckpointRestore({
            preview,
            selectedPaths: state.selectedPaths,
            confirmOverwriteConflicts: state.confirmOverwriteConflicts,
            submitting: state.submitting,
            loading: state.previewLoading,
          })
        ) {
          return null;
        }

        const selectedList = preview.files
          .filter((file) => state.selectedPaths.has(file.path))
          .map((file) => file.path);
        const overwrittenUnsavedPaths = getSelectedUnsavedPaths(
          preview.files,
          state.selectedPaths,
        );
        const hasConflictsSelected = requiresConflictOverwriteConfirmation(
          preview.files,
          state.selectedPaths,
        );

        set({
          submitting: true,
          submitError: null,
          toctouRefreshed: false,
          restoreInProgress: true,
          activeRestoreThreadId: request.threadId,
          activeRestoreTurnId: request.turnId,
        });

        try {
          const unsavedPaths = collectDirtyPaths(request.executionRoot);
          const result = await runRestore({
            threadId: request.threadId,
            turnId: request.turnId,
            scope: request.scope,
            selectedPaths: selectedList,
            allowOverwriteConflicts:
              hasConflictsSelected && state.confirmOverwriteConflicts,
            unsavedPaths,
          });
          const affectedPaths = collectAffectedRestorePaths(
            preview,
            state.selectedPaths,
            result.restoredPaths,
          );
          await syncWorkbench({
            executionRoot: request.executionRoot,
            affectedPaths,
            overwrittenUnsavedPaths,
          });
          set({
            submitting: false,
            restoreInProgress: false,
            activeRestoreThreadId: null,
            activeRestoreTurnId: null,
          });
          get().closeDialog();
          return result;
        } catch (error) {
          const parsed = parseCheckpointError(error);
          set({
            submitting: false,
            restoreInProgress: false,
            activeRestoreThreadId: null,
            activeRestoreTurnId: null,
          });
          if (parsed.isConflictConfirmationRequired) {
            set({
              toctouRefreshed: true,
              submitError: null,
              confirmOverwriteConflicts: false,
            });
            await loadPreview(request.scope);
            return null;
          }
          set({ submitError: parsed });
          return null;
        }
      },

      // Resets dialog visibility, preview/selection state, and in-flight restore lock to initial defaults.
      reset: () => {
        previewGen += 1;
        diffGen += 1;
        set({ ...INITIAL_STATE });
      },
    };
  });
}

/** Singleton checkpoint restore dialog store shared between timeline cards and the modal host. */
export const checkpointRestoreDialogStore =
  createCheckpointRestoreDialogStore();

// React selector hook bound to the shared singleton `checkpointRestoreDialogStore`.
export function useCheckpointRestoreDialogStore<T>(
  selector: (state: CheckpointRestoreDialogState) => T,
): T {
  const getSnapshot = () => selector(checkpointRestoreDialogStore.getState());
  return useSyncExternalStore(
    checkpointRestoreDialogStore.subscribe,
    getSnapshot,
    getSnapshot,
  );
}

// Opens the host-mounted checkpoint restore dialog for one turn checkpoint.
export function openCheckpointRestoreDialog(
  input: OpenCheckpointRestoreDialogInput,
): void {
  checkpointRestoreDialogStore.getState().openDialog(input);
}

// Closes the host-mounted checkpoint restore dialog.
export function closeCheckpointRestoreDialog(): void {
  checkpointRestoreDialogStore.getState().closeDialog();
}
