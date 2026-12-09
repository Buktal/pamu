/**
 * Cohesive tab-lifecycle orchestration actions for disk preview loading, silent background recheck,
 * conflict/path-change resolution, serialized CAS saving, and unsaved draft discard.
 * Scoped strictly by execution `rootKey` and forwards `(workspaceId, worktreePath)` to backend IPC.
 */
import type {
  WorkspaceFilePreview,
  WriteWorkspaceFileRequest,
} from "@pamu/contracts";
import { sanitizePreviewErrorMessage } from "../file-preview/filePreviewModel";
import { normalizeRelativePath } from "../file-tree/fileTreeModel";
import {
  classifyPreviewPathChangeError,
  type FileTabConflictState,
  parseFileSaveError,
  type SaveFileTabOutcome,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
  type WorkspaceFileEditorTransport,
  type WorkspaceFileTabState,
} from "./fileEditorModel";
import {
  applyAdoptDiskToTab,
  applyConflictWriteToTab,
  applyDiscardChangesToTab,
  applyExternalConflictToTab,
  applyExternalPathChangeToTab,
  applyPathChangedWriteToTab,
  applyPreviewPathChangeToTab,
  applyPreviewToCleanTab,
  applyPreviewToDirtyTab,
  applyResetTabToCleanPreview,
  applySavedWriteToTab,
  applySaveErrorToTab,
  applySaveStartedToTab,
  applyToggleConflictDiffToTab,
  buildTextPreviewFromConflict,
  collectDirtyEditorTabEntries,
  getExecutionRootFileEditorSlice,
} from "./fileEditorTransitions";
import type { SaveQueueOptions, WorkspaceFileSaveQueue } from "./fileSaveQueue";

interface TabLifecyclePort {
  transport: WorkspaceFileEditorTransport;
  previewLoadGen: Map<string, number>;
  saveQueue: WorkspaceFileSaveQueue<SaveFileTabOutcome>;
  fileKey: (rootKey: string, relativePath: string) => string;
  getByRoot: () => Record<string, WorkspaceFileEditorSlice>;
  updateSlice: (
    rootKey: string,
    updater: (slice: WorkspaceFileEditorSlice) => WorkspaceFileEditorSlice,
  ) => void;
  updateTab: (
    rootKey: string,
    relativePath: string,
    updater: (tab: WorkspaceFileTabState) => WorkspaceFileTabState,
  ) => void;
}

export type FileEditorLifecycleActions = Pick<
  WorkspaceFileEditorStoreState,
  | "refreshTabFromDisk"
  | "recheckExecutionRootTabsFromDisk"
  | "applyExternalConflict"
  | "applyExternalPathChange"
  | "setTabShowingConflictDiff"
  | "adoptDiskVersion"
  | "resolveConflictWithDisk"
  | "saveTab"
  | "discardTabChanges"
  | "overwriteConflictWithDraft"
  | "recreateMissingFileFromDraft"
  | "saveAllDirtyTabs"
  | "discardAllDirtyTabs"
> & {
  loadTabPreview: (
    rootKey: string,
    relativePath: string,
    options: { silent: boolean; preserveViewMode: boolean },
  ) => Promise<void>;
};

// Creates cohesive disk-sync, conflict-resolution, ordered-save, and discard actions for one editor store.
export function createFileEditorActions(
  port: TabLifecyclePort,
): FileEditorLifecycleActions {
  const {
    transport,
    previewLoadGen,
    saveQueue,
    fileKey,
    getByRoot,
    updateSlice,
    updateTab,
  } = port;

  // Looks up one open tab snapshot by execution root key and normalized relative path.
  const findTab = (
    rootKey: string,
    relativePath: string,
  ): WorkspaceFileTabState | undefined =>
    getExecutionRootFileEditorSlice(getByRoot(), rootKey).tabs.find(
      (tab) => tab.relativePath === relativePath,
    );

  // Loads or silently refreshes one tab's preview with monotonic generation cancellation.
  const loadTabPreview = async (
    rootKey: string,
    relativePath: string,
    options: { silent: boolean; preserveViewMode: boolean },
  ): Promise<void> => {
    const slice = getByRoot()[rootKey];
    if (!slice?.workspaceId) return;
    const existingTab = slice.tabs.find(
      (tab) => tab.relativePath === relativePath,
    );
    if (options.silent && existingTab?.saving) {
      return;
    }

    const key = fileKey(rootKey, relativePath);
    const nextGen = (previewLoadGen.get(key) ?? 0) + 1;
    previewLoadGen.set(key, nextGen);

    if (!options.silent) {
      updateTab(rootKey, relativePath, (tab) => ({
        ...tab,
        loading: true,
        previewError: null,
      }));
    }

    try {
      const preview = await transport.readWorkspaceFilePreview({
        workspaceId: slice.workspaceId,
        worktreePath: slice.worktreePath,
        relativePath,
      });
      if (previewLoadGen.get(key) !== nextGen) return;
      updateTab(rootKey, relativePath, (tab) =>
        tab.dirty
          ? applyPreviewToDirtyTab(tab, preview)
          : applyPreviewToCleanTab(tab, preview, options.preserveViewMode),
      );
    } catch (error) {
      if (previewLoadGen.get(key) !== nextGen) return;
      const latestSlice = getByRoot()[rootKey];
      const basePath =
        latestSlice?.executionPath ?? latestSlice?.workspacePath ?? null;
      const pathChangeReason = classifyPreviewPathChangeError(error);
      const sanitized = sanitizePreviewErrorMessage(error, basePath);
      updateTab(rootKey, relativePath, (tab) => {
        if (pathChangeReason) {
          return applyPreviewPathChangeToTab(tab, pathChangeReason);
        }
        if (tab.dirty) {
          return { ...tab, loading: false };
        }
        return {
          ...tab,
          loading: false,
          preview: options.silent ? tab.preview : null,
          previewError: sanitized,
        };
      });
    }
  };

  // Resolves a conflict by adopting the authoritative disk preview and resetting the CodeMirror buffer.
  const adoptDiskVersion = (
    rootKey: string,
    rawPath: string,
    preview: WorkspaceFilePreview,
  ): void => {
    const relativePath = normalizeRelativePath(rawPath);
    updateTab(rootKey, relativePath, (tab) =>
      applyAdoptDiskToTab(tab, preview),
    );
  };

  // Resolves an active conflict by adopting reviewed text disk content or reloading non-text/oversized disk previews.
  const resolveConflictWithDisk = async (
    rootKey: string,
    rawPath: string,
  ): Promise<void> => {
    const relativePath = normalizeRelativePath(rawPath);
    const tab = findTab(rootKey, relativePath);
    if (tab?.editState.kind !== "conflict") return;

    const textPreview = buildTextPreviewFromConflict(tab);
    if (textPreview) {
      adoptDiskVersion(rootKey, relativePath, textPreview);
      return;
    }

    updateTab(rootKey, relativePath, (entry) =>
      applyResetTabToCleanPreview(entry),
    );
    await loadTabPreview(rootKey, relativePath, {
      silent: false,
      preserveViewMode: false,
    });
  };

  // Persists one edited tab atomically through the per-file ordered save queue with CAS validation.
  const saveTab = (
    rootKey: string,
    rawPath: string,
    options: SaveQueueOptions = {},
  ): Promise<SaveFileTabOutcome> => {
    const relativePath = normalizeRelativePath(rawPath);
    const key = fileKey(rootKey, relativePath);

    return saveQueue.enqueue(key, options, async (effectiveOptions) => {
      const slice = getExecutionRootFileEditorSlice(getByRoot(), rootKey);
      const tab = slice.tabs.find((t) => t.relativePath === relativePath);
      if (!slice.workspaceId || !tab || tab.draftContent === null) {
        return { kind: "noop" };
      }
      if (
        !tab.dirty &&
        !effectiveOptions.force &&
        !effectiveOptions.allowCreateIfMissing
      ) {
        return { kind: "noop" };
      }

      const contentToSave = tab.draftContent;
      const request: WriteWorkspaceFileRequest = {
        workspaceId: slice.workspaceId,
        worktreePath: slice.worktreePath,
        relativePath,
        content: contentToSave,
        expectedRevision: tab.baseRevision,
        hasUtf8Bom: tab.hasUtf8Bom,
        lineEnding: tab.lineEnding,
        force: Boolean(effectiveOptions.force),
        allowCreateIfMissing: Boolean(effectiveOptions.allowCreateIfMissing),
      };

      updateTab(rootKey, relativePath, (entry) => applySaveStartedToTab(entry));

      try {
        const result = await transport.writeWorkspaceFile(request);
        if (result.kind === "saved") {
          updateTab(rootKey, relativePath, (entry) =>
            applySavedWriteToTab(entry, contentToSave, result),
          );
          return { kind: "saved", result };
        }
        if (result.kind === "conflict") {
          updateTab(rootKey, relativePath, (entry) =>
            applyConflictWriteToTab(entry, result),
          );
          return { kind: "conflict", result };
        }
        updateTab(rootKey, relativePath, (entry) =>
          applyPathChangedWriteToTab(entry, result),
        );
        return { kind: "path_changed", result };
      } catch (error) {
        const parsedError = parseFileSaveError(
          error,
          slice.executionPath ?? slice.workspacePath,
        );
        updateTab(rootKey, relativePath, (entry) =>
          applySaveErrorToTab(entry, parsedError),
        );
        return { kind: "error", error: parsedError };
      }
    });
  };

  // Discards unsaved edits: adopts latest disk version on conflict, preserves missing-on-disk state, or restores baseline text.
  const discardTabChanges = async (
    rootKey: string,
    rawPath: string,
  ): Promise<void> => {
    const relativePath = normalizeRelativePath(rawPath);
    const currentTab = findTab(rootKey, relativePath);
    if (!currentTab) return;

    // On an active disk conflict, discarding local edits must adopt the latest disk version rather than stale pre-conflict text.
    if (currentTab.editState.kind === "conflict") {
      updateSlice(rootKey, (slice) => ({ ...slice, notice: null }));
      await resolveConflictWithDisk(rootKey, relativePath);
      return;
    }

    updateSlice(rootKey, (slice) => ({ ...slice, notice: null }));
    updateTab(rootKey, relativePath, (tab) => applyDiscardChangesToTab(tab));
  };

  return {
    loadTabPreview,

    // Silently refreshes an open tab from disk (clean reload without flicker; optional forceClean reset for overwritten drafts).
    refreshTabFromDisk: async (rootKey, rawPath, options) => {
      const relativePath = normalizeRelativePath(rawPath);
      if (!findTab(rootKey, relativePath)) return;
      if (options?.forceClean) {
        updateTab(rootKey, relativePath, (entry) =>
          applyResetTabToCleanPreview(entry),
        );
      }
      await loadTabPreview(rootKey, relativePath, {
        silent: options?.silent ?? true,
        preserveViewMode: true,
      });
    },

    // Silently rechecks all open tabs (or a filtered subset) in one execution root against disk without flicker.
    recheckExecutionRootTabsFromDisk: async (rootKey, filterPaths) => {
      const slice = getExecutionRootFileEditorSlice(getByRoot(), rootKey);
      if (slice.tabs.length === 0) return;

      const filterSet = filterPaths
        ? new Set(filterPaths.map(normalizeRelativePath))
        : null;
      const targets = slice.tabs.filter(
        (tab) =>
          !tab.saving &&
          (filterSet === null || filterSet.has(tab.relativePath)),
      );
      if (targets.length === 0) return;

      await Promise.all(
        targets.map((tab) =>
          loadTabPreview(rootKey, tab.relativePath, {
            silent: true,
            preserveViewMode: true,
          }),
        ),
      );
    },

    // Records an externally detected disk revision conflict on a dirty tab.
    applyExternalConflict: (
      rootKey,
      rawPath,
      conflict: Omit<FileTabConflictState, "detectedAt" | "showingDiff">,
    ) => {
      updateTab(rootKey, normalizeRelativePath(rawPath), (tab) =>
        applyExternalConflictToTab(tab, conflict),
      );
    },

    // Records an externally detected file deletion or replacement on an open tab.
    applyExternalPathChange: (rootKey, rawPath, reason) => {
      updateTab(rootKey, normalizeRelativePath(rawPath), (tab) =>
        applyExternalPathChangeToTab(tab, reason),
      );
    },

    // Toggles inline conflict diff display state on one tab.
    setTabShowingConflictDiff: (rootKey, rawPath, showingDiff) => {
      updateTab(rootKey, normalizeRelativePath(rawPath), (tab) =>
        applyToggleConflictDiffToTab(tab, showingDiff),
      );
    },

    adoptDiskVersion,
    resolveConflictWithDisk,
    saveTab,
    discardTabChanges,

    // Resolves a disk conflict by explicitly force-writing the user's unsaved buffer (`force: true`).
    overwriteConflictWithDraft: (rootKey, rawPath) =>
      saveTab(rootKey, rawPath, { force: true }),

    // Recreates a missing file on disk from the preserved unsaved buffer (`allowCreateIfMissing: true`), refusing directory conflicts.
    recreateMissingFileFromDraft: async (rootKey, rawPath) => {
      const relativePath = normalizeRelativePath(rawPath);
      const tab = findTab(rootKey, relativePath);
      if (
        !tab ||
        (tab.editState.kind === "missing" &&
          tab.editState.pathChange.reason === "replaced_by_directory")
      ) {
        return { kind: "noop" };
      }
      return saveTab(rootKey, relativePath, {
        allowCreateIfMissing: true,
      });
    },

    // Sequentially saves all dirty tabs (scoped to a root, a workspace, or globally), aborting on first failure.
    saveAllDirtyTabs: async (scope) => {
      const targets = collectDirtyEditorTabEntries(getByRoot(), scope);
      let savedCount = 0;
      for (const target of targets) {
        const outcome = await saveTab(target.rootKey, target.relativePath);
        if (outcome.kind === "saved") {
          savedCount += 1;
          continue;
        }
        if (outcome.kind === "noop") continue;
        return {
          ok: false,
          savedCount,
          failedTab: {
            workspaceId: target.workspaceId,
            worktreePath: target.worktreePath,
            rootKey: target.rootKey,
            executionRootKey: target.executionRootKey,
            relativePath: target.relativePath,
          },
          outcome,
        };
      }
      return { ok: true, savedCount };
    },

    // Discards unsaved changes across all dirty tabs in one root, one workspace, or across every workspace.
    discardAllDirtyTabs: (scope) => {
      const targets = collectDirtyEditorTabEntries(getByRoot(), scope);
      for (const target of targets) {
        void discardTabChanges(target.rootKey, target.relativePath);
      }
    },
  };
}
