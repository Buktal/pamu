/**
 * Pure immutable state-transition helpers for the per-workspace multi-file editor store.
 * Drives every `FileTabEditState` lifecycle transition (clean, dirty, save_error, conflict, missing),
 * LRU clean-tab eviction, tab closure, and host `UnsavedFileBufferSummary[]` derivation.
 */
import {
  type UnsavedFileBufferSummary,
  WORKSPACE_EDIT_MAX_BYTES,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceFileConflictDiskContent,
  type WorkspaceFilePathChangeReason,
  type WorkspaceFilePreview,
  type WorkspaceFileWriteResult,
} from "@pamu/contracts";
import { classifyWorkspaceFilePreview } from "../file-preview/filePreviewModel";
import {
  areEditorContentsEquivalent,
  buildTabEditLifecycle,
  countEditorTextLines,
  type EditorDirtyScope,
  type FileSaveErrorInfo,
  type FileTabConflictState,
  type FileTabEditState,
  type FileTabPathChangeState,
  measureUtf8ByteLength,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileTabState,
  withTabEditState,
} from "./fileEditorModel";

export type { WorkspaceFileEditorSlice };

export const EMPTY_WORKSPACE_FILE_EDITOR_SLICE: WorkspaceFileEditorSlice = {
  rootKey: "",
  workspaceId: "",
  worktreePath: null,
  executionRootKey: "",
  workspaceName: null,
  workspacePath: null,
  executionPath: null,
  tabs: [],
  activeTabPath: null,
  notice: null,
};

// Returns the execution-root file-editor slice or an immutable empty default.
export function getExecutionRootFileEditorSlice(
  byRoot: Record<string, WorkspaceFileEditorSlice>,
  rootKey: string | null,
): WorkspaceFileEditorSlice {
  if (!rootKey) return EMPTY_WORKSPACE_FILE_EDITOR_SLICE;
  return byRoot[rootKey] ?? EMPTY_WORKSPACE_FILE_EDITOR_SLICE;
}

// Sums UTF-8 byte lengths across all dirty tabs in a workspace, optionally excluding one path.
export function sumDirtyBytes(
  tabs: readonly WorkspaceFileTabState[],
  excludeRelativePath?: string,
): number {
  let total = 0;
  for (const tab of tabs) {
    if (tab.dirty && tab.relativePath !== excludeRelativePath) {
      total += tab.draftByteLength;
    }
  }
  return total;
}

// Selects the least-recently-accessed clean, non-saving tab eligible for LRU eviction under the 16-tab cap.
export function findLruCleanTabToEvict(
  tabs: readonly WorkspaceFileTabState[],
): WorkspaceFileTabState | null {
  let candidate: WorkspaceFileTabState | null = null;
  for (const tab of tabs) {
    if (tab.dirty || tab.saving) continue;
    if (!candidate || tab.lastAccessedAt < candidate.lastAccessedAt) {
      candidate = tab;
    }
  }
  return candidate;
}

// Creates a fresh loading tab descriptor initialized in the `clean` edit lifecycle state.
export function createInitialTab(
  relativePath: string,
  lastAccessedAt: number,
): WorkspaceFileTabState {
  return {
    relativePath,
    preview: null,
    loading: true,
    previewError: null,
    viewMode: "rendered",
    mode: "preview",
    wrapLines: false,
    baseContent: null,
    baseRevision: null,
    baseModifiedUnixMs: null,
    hasUtf8Bom: false,
    lineEnding: "lf",
    draftContent: null,
    draftByteLength: 0,
    lastAccessedAt,
    editorResetNonce: 0,
    ...buildTabEditLifecycle({ kind: "clean" }),
  };
}

// Converts a freshly read disk preview into a `WorkspaceFileConflictDiskContent` payload for dirty conflict detection.
export function previewToConflictDiskContent(
  preview: WorkspaceFilePreview,
): WorkspaceFileConflictDiskContent {
  if (preview.kind !== "text") {
    return { kind: "binary" };
  }
  if (preview.truncated || preview.byteLength > WORKSPACE_EDIT_MAX_BYTES) {
    return { kind: "too_large", limitBytes: WORKSPACE_EDIT_MAX_BYTES };
  }
  return {
    kind: "text",
    content: preview.content,
    hasUtf8Bom: preview.hasUtf8Bom,
    lineEnding: preview.lineEnding,
  };
}

// Transitions an eligible read-only text tab into edit mode while clearing any stale save error.
export function applyEnterEditModeToTab(
  tab: WorkspaceFileTabState,
  textPreview: Extract<WorkspaceFilePreview, { kind: "text" }>,
): WorkspaceFileTabState {
  const nextEditState: FileTabEditState =
    tab.editState.kind === "save_error"
      ? { kind: "dirty", saving: false }
      : tab.editState;
  return withTabEditState(tab, nextEditState, {
    mode: "edit",
    baseContent: tab.baseContent ?? textPreview.content,
    baseRevision: tab.baseRevision ?? textPreview.revision,
    baseModifiedUnixMs: tab.baseModifiedUnixMs ?? textPreview.modifiedUnixMs,
    hasUtf8Bom: textPreview.hasUtf8Bom,
    lineEnding: textPreview.lineEnding,
    draftContent: tab.draftContent ?? textPreview.content,
  });
}

// Applies a user draft edit onto an open tab while preserving in-flight saving, conflict, or path-change states.
export function applyDraftContentToTab(
  tab: WorkspaceFileTabState,
  content: string,
  isDirty: boolean,
  nextBytes: number,
): WorkspaceFileTabState {
  let nextEditState: FileTabEditState;
  switch (tab.editState.kind) {
    case "conflict":
      // Keep the conflict (and any in-flight overwrite lock) active until explicitly resolved.
      nextEditState = {
        kind: "conflict",
        conflict: tab.editState.conflict,
        saving: tab.editState.saving,
        saveError: null,
      };
      break;
    case "missing": {
      const wasSaving = tab.editState.dirty ? tab.editState.saving : false;
      nextEditState =
        isDirty || wasSaving
          ? {
              kind: "missing",
              dirty: true,
              pathChange: tab.editState.pathChange,
              saving: wasSaving,
              saveError: null,
            }
          : {
              kind: "missing",
              dirty: false,
              pathChange: tab.editState.pathChange,
            };
      break;
    }
    case "dirty":
      nextEditState =
        isDirty || tab.editState.saving
          ? { kind: "dirty", saving: tab.editState.saving }
          : { kind: "clean" };
      break;
    case "clean":
    case "save_error":
      nextEditState = isDirty
        ? { kind: "dirty", saving: false }
        : { kind: "clean" };
      break;
  }

  return withTabEditState(tab, nextEditState, {
    draftContent: content,
    draftByteLength: nextBytes,
  });
}

// Applies a freshly loaded `WorkspaceFilePreview` onto a clean tab descriptor.
export function applyPreviewToCleanTab(
  tab: WorkspaceFileTabState,
  preview: WorkspaceFilePreview,
  preserveViewMode: boolean,
): WorkspaceFileTabState {
  const classified = classifyWorkspaceFilePreview(preview);
  const nextViewMode = preserveViewMode
    ? tab.viewMode
    : classified.kind === "markdown" || classified.kind === "svg"
      ? classified.defaultMode
      : "source";

  if (preview.kind === "text") {
    const canStayInEdit =
      tab.mode === "edit" &&
      !preview.truncated &&
      preview.byteLength <= WORKSPACE_EDIT_MAX_BYTES &&
      preview.revision !== null;
    const isIdenticalCleanSnapshot =
      tab.preview?.kind === "text" &&
      !tab.loading &&
      tab.previewError === null &&
      tab.editState.kind === "clean" &&
      tab.viewMode === nextViewMode &&
      tab.mode === (canStayInEdit ? "edit" : "preview") &&
      tab.baseRevision !== null &&
      tab.baseRevision === preview.revision &&
      tab.baseContent === preview.content &&
      tab.hasUtf8Bom === preview.hasUtf8Bom &&
      tab.lineEnding === preview.lineEnding &&
      tab.preview.byteLength === preview.byteLength &&
      tab.preview.truncated === preview.truncated;
    if (isIdenticalCleanSnapshot) {
      return tab;
    }

    const contentChanged =
      tab.baseContent !== null && tab.baseContent !== preview.content;
    return withTabEditState(
      tab,
      { kind: "clean" },
      {
        preview,
        loading: false,
        previewError: null,
        viewMode: nextViewMode,
        mode: canStayInEdit ? "edit" : "preview",
        baseContent: preview.content,
        baseRevision: preview.revision,
        baseModifiedUnixMs: preview.modifiedUnixMs,
        hasUtf8Bom: preview.hasUtf8Bom,
        lineEnding: preview.lineEnding,
        draftContent: canStayInEdit ? preview.content : null,
        draftByteLength: 0,
        editorResetNonce:
          contentChanged || (tab.mode === "edit" && !canStayInEdit)
            ? tab.editorResetNonce + 1
            : tab.editorResetNonce,
      },
    );
  }

  return withTabEditState(
    tab,
    { kind: "clean" },
    {
      preview,
      loading: false,
      previewError: null,
      viewMode: nextViewMode,
      mode: "preview",
      baseContent: null,
      baseRevision: null,
      baseModifiedUnixMs: null,
      hasUtf8Bom: false,
      lineEnding: "lf",
      draftContent: null,
      draftByteLength: 0,
      editorResetNonce:
        tab.mode === "edit" ? tab.editorResetNonce + 1 : tab.editorResetNonce,
    },
  );
}

// Reconciles a freshly read disk preview against a dirty tab, flagging a conflict if disk revision diverged.
export function applyPreviewToDirtyTab(
  tab: WorkspaceFileTabState,
  preview: WorkspaceFilePreview,
): WorkspaceFileTabState {
  const diskRevision = preview.kind === "text" ? preview.revision : null;
  if (diskRevision && diskRevision === tab.baseRevision) {
    const nextEditState: FileTabEditState =
      tab.editState.kind === "save_error"
        ? tab.editState
        : { kind: "dirty", saving: false };
    return withTabEditState(tab, nextEditState, { loading: false });
  }

  const showingDiff =
    tab.editState.kind === "conflict"
      ? tab.editState.conflict.showingDiff
      : false;
  return withTabEditState(
    tab,
    {
      kind: "conflict",
      saving: false,
      conflict: {
        currentRevision: diskRevision ?? `non-text:${preview.kind}`,
        currentByteLength: preview.byteLength,
        currentModifiedUnixMs:
          preview.kind === "text" ? preview.modifiedUnixMs : null,
        diskContent: previewToConflictDiskContent(preview),
        detectedAt: Date.now(),
        showingDiff,
      },
    },
    { loading: false },
  );
}

// Applies an externally detected path deletion or directory replacement while keeping dirty drafts intact.
export function applyPreviewPathChangeToTab(
  tab: WorkspaceFileTabState,
  reason: WorkspaceFilePathChangeReason,
): WorkspaceFileTabState {
  const pathChange: FileTabPathChangeState = {
    reason,
    detectedAt: Date.now(),
  };
  if (tab.dirty) {
    return withTabEditState(
      tab,
      { kind: "missing", dirty: true, pathChange, saving: false },
      { loading: false },
    );
  }
  return withTabEditState(
    tab,
    { kind: "missing", dirty: false, pathChange },
    {
      loading: false,
      previewError: null,
      mode: "preview",
      draftContent: null,
      draftByteLength: 0,
      editorResetNonce: tab.editorResetNonce + 1,
    },
  );
}

// Marks an open tab as actively saving while preserving conflict/missing recovery context during in-flight I/O.
export function applySaveStartedToTab(
  tab: WorkspaceFileTabState,
): WorkspaceFileTabState {
  switch (tab.editState.kind) {
    case "conflict":
      return withTabEditState(tab, {
        ...tab.editState,
        saving: true,
        saveError: null,
      });
    case "missing":
      if (tab.editState.dirty) {
        return withTabEditState(tab, {
          ...tab.editState,
          saving: true,
          saveError: null,
        });
      }
      return withTabEditState(tab, { kind: "dirty", saving: true });
    case "clean":
    case "dirty":
    case "save_error":
      return withTabEditState(tab, { kind: "dirty", saving: true });
  }
}

// Records a recoverable save failure while preserving any active conflict or missing-file recovery context.
export function applySaveErrorToTab(
  tab: WorkspaceFileTabState,
  error: FileSaveErrorInfo,
): WorkspaceFileTabState {
  if (tab.editState.kind === "conflict") {
    return withTabEditState(tab, {
      ...tab.editState,
      saving: false,
      saveError: error,
    });
  }
  if (tab.editState.kind === "missing" && tab.editState.dirty) {
    return withTabEditState(tab, {
      ...tab.editState,
      saving: false,
      saveError: error,
    });
  }
  return withTabEditState(tab, { kind: "save_error", error });
}

// Dismisses an inline save failure banner while keeping any underlying conflict or path-change state intact.
export function applyDismissSaveErrorToTab(
  tab: WorkspaceFileTabState,
): WorkspaceFileTabState {
  if (tab.editState.kind === "save_error") {
    return withTabEditState(tab, { kind: "dirty", saving: false });
  }
  if (tab.editState.kind === "conflict" && tab.editState.saveError) {
    return withTabEditState(tab, { ...tab.editState, saveError: null });
  }
  if (
    tab.editState.kind === "missing" &&
    tab.editState.dirty &&
    tab.editState.saveError
  ) {
    return withTabEditState(tab, { ...tab.editState, saveError: null });
  }
  return tab;
}

// Records an externally reported conflict on a tab while preserving any open diff view toggle.
export function applyExternalConflictToTab(
  tab: WorkspaceFileTabState,
  conflict: Omit<FileTabConflictState, "detectedAt" | "showingDiff">,
): WorkspaceFileTabState {
  const showingDiff =
    tab.editState.kind === "conflict"
      ? tab.editState.conflict.showingDiff
      : false;
  return withTabEditState(tab, {
    kind: "conflict",
    saving: false,
    conflict: {
      ...conflict,
      detectedAt: Date.now(),
      showingDiff,
    },
  });
}

// Records an externally reported deletion or directory replacement while preserving dirty status.
export function applyExternalPathChangeToTab(
  tab: WorkspaceFileTabState,
  reason: WorkspaceFilePathChangeReason,
): WorkspaceFileTabState {
  const pathChange: FileTabPathChangeState = {
    reason,
    detectedAt: Date.now(),
  };
  const nextEditState: FileTabEditState = tab.dirty
    ? { kind: "missing", dirty: true, pathChange, saving: false }
    : { kind: "missing", dirty: false, pathChange };
  return withTabEditState(tab, nextEditState);
}

// Toggles inline conflict diff visibility when the tab is currently in the `conflict` state.
export function applyToggleConflictDiffToTab(
  tab: WorkspaceFileTabState,
  showingDiff: boolean,
): WorkspaceFileTabState {
  if (tab.editState.kind !== "conflict") return tab;
  return withTabEditState(tab, {
    ...tab.editState,
    conflict: { ...tab.editState.conflict, showingDiff },
  });
}

// Adopts an authoritative disk preview on a tab and bumps `editorResetNonce` to reset CodeMirror state.
export function applyAdoptDiskToTab(
  tab: WorkspaceFileTabState,
  preview: WorkspaceFilePreview,
): WorkspaceFileTabState {
  const adopted = applyPreviewToCleanTab(tab, preview, true);
  return withTabEditState(
    adopted,
    { kind: "clean" },
    { editorResetNonce: tab.editorResetNonce + 1 },
  );
}

// Resets a conflicted tab to clean preview before reloading a non-text or oversized disk preview.
export function applyResetTabToCleanPreview(
  tab: WorkspaceFileTabState,
): WorkspaceFileTabState {
  return withTabEditState(
    tab,
    { kind: "clean" },
    {
      mode: "preview",
      draftContent: null,
      draftByteLength: 0,
      editorResetNonce: tab.editorResetNonce + 1,
    },
  );
}

// Discards non-conflict edits, preserving missing-on-disk read-only state or restoring baseline text.
export function applyDiscardChangesToTab(
  tab: WorkspaceFileTabState,
): WorkspaceFileTabState {
  if (tab.editState.kind === "missing") {
    return withTabEditState(
      tab,
      {
        kind: "missing",
        dirty: false,
        pathChange: tab.editState.pathChange,
      },
      {
        mode: "preview",
        draftContent: null,
        draftByteLength: 0,
        editorResetNonce: tab.editorResetNonce + 1,
      },
    );
  }
  return withTabEditState(
    tab,
    { kind: "clean" },
    {
      draftContent: tab.baseContent,
      draftByteLength: 0,
      editorResetNonce: tab.editorResetNonce + 1,
    },
  );
}

// Constructs an authoritative text `WorkspaceFilePreview` from a tab's cached text conflict payload.
export function buildTextPreviewFromConflict(
  tab: WorkspaceFileTabState,
): Extract<WorkspaceFilePreview, { kind: "text" }> | null {
  if (tab.editState.kind !== "conflict") {
    return null;
  }
  const conflict = tab.editState.conflict;
  if (conflict.diskContent.kind !== "text") {
    return null;
  }
  const { content, hasUtf8Bom, lineEnding } = conflict.diskContent;
  const leaf = tab.relativePath.split("/").pop() ?? tab.relativePath;
  const dot = leaf.lastIndexOf(".");
  const inferredExt =
    dot > 0 && dot < leaf.length - 1 ? leaf.slice(dot + 1).toLowerCase() : null;
  const extension =
    tab.preview?.kind === "text" ? tab.preview.extension : inferredExt;
  return {
    kind: "text",
    relativePath: tab.relativePath,
    content,
    byteLength: conflict.currentByteLength,
    lineCount: countEditorTextLines(content),
    truncated: false,
    limitBytes:
      tab.preview?.kind === "text"
        ? tab.preview.limitBytes
        : WORKSPACE_PREVIEW_MAX_BYTES,
    extension,
    revision: conflict.currentRevision,
    modifiedUnixMs: conflict.currentModifiedUnixMs,
    hasUtf8Bom,
    lineEnding,
  };
}

// Applies a successful `saved` write result while preserving dirty state if newer edits arrived during I/O.
export function applySavedWriteToTab(
  entry: WorkspaceFileTabState,
  contentToSave: string,
  result: Extract<WorkspaceFileWriteResult, { kind: "saved" }>,
): WorkspaceFileTabState {
  const latestDraft = entry.draftContent ?? contentToSave;
  const stillDirty = !areEditorContentsEquivalent(latestDraft, contentToSave);
  const nextPreview: WorkspaceFilePreview | null =
    entry.preview?.kind === "text"
      ? {
          ...entry.preview,
          content: contentToSave,
          byteLength: result.byteLength,
          lineCount: countEditorTextLines(contentToSave),
          truncated: false,
          revision: result.revision,
          modifiedUnixMs: result.modifiedUnixMs,
          hasUtf8Bom: result.hasUtf8Bom,
          lineEnding: result.lineEnding,
        }
      : entry.preview;

  const nextEditState: FileTabEditState = stillDirty
    ? { kind: "dirty", saving: false }
    : { kind: "clean" };

  return withTabEditState(entry, nextEditState, {
    preview: nextPreview,
    baseContent: contentToSave,
    baseRevision: result.revision,
    baseModifiedUnixMs: result.modifiedUnixMs,
    hasUtf8Bom: result.hasUtf8Bom,
    lineEnding: result.lineEnding,
    draftByteLength: stillDirty ? measureUtf8ByteLength(latestDraft) : 0,
  });
}

// Applies a CAS `conflict` write result onto a tab while preserving the user's unsaved draft.
export function applyConflictWriteToTab(
  entry: WorkspaceFileTabState,
  result: Extract<WorkspaceFileWriteResult, { kind: "conflict" }>,
): WorkspaceFileTabState {
  const showingDiff =
    entry.editState.kind === "conflict"
      ? entry.editState.conflict.showingDiff
      : false;
  return withTabEditState(entry, {
    kind: "conflict",
    saving: false,
    conflict: {
      currentRevision: result.currentRevision,
      currentByteLength: result.currentByteLength,
      currentModifiedUnixMs: result.currentModifiedUnixMs,
      diskContent: result.diskContent,
      detectedAt: Date.now(),
      showingDiff,
    },
  });
}

// Applies a `path_changed` write result onto a tab while preserving the user's unsaved draft.
export function applyPathChangedWriteToTab(
  entry: WorkspaceFileTabState,
  result: Extract<WorkspaceFileWriteResult, { kind: "path_changed" }>,
): WorkspaceFileTabState {
  return withTabEditState(entry, {
    kind: "missing",
    dirty: true,
    saving: false,
    pathChange: {
      reason: result.reason,
      detectedAt: Date.now(),
    },
  });
}

// Computes the next workspace slice after closing one tab and shifting focus to the nearest neighbor.
export function computeClosedFileTabSlice(
  slice: WorkspaceFileEditorSlice,
  relativePath: string,
): WorkspaceFileEditorSlice {
  const closedIndex = slice.tabs.findIndex(
    (tab) => tab.relativePath === relativePath,
  );
  if (closedIndex === -1) return slice;
  const remaining = slice.tabs.filter(
    (tab) => tab.relativePath !== relativePath,
  );
  const nextActive =
    slice.activeTabPath === relativePath
      ? (remaining[Math.max(0, closedIndex - 1)]?.relativePath ?? null)
      : slice.activeTabPath;
  return {
    ...slice,
    tabs: remaining,
    activeTabPath: nextActive,
    notice: null,
  };
}

/** Detailed dirty tab descriptor carrying both frontend `rootKey` and host summary metadata. */
export interface DirtyEditorTabEntry {
  rootKey: string;
  workspaceId: string;
  worktreePath: string | null;
  executionRootKey: string;
  workspaceName: string | null;
  relativePath: string;
  hasConflict: boolean;
  missingOnDisk: boolean;
}

// Collects dirty tabs matching an optional execution-root or workspace scope across all roots.
export function collectDirtyEditorTabEntries(
  byRoot: Record<string, WorkspaceFileEditorSlice>,
  scope?: EditorDirtyScope,
): DirtyEditorTabEntry[] {
  const entries: DirtyEditorTabEntry[] = [];
  const rootKeys = scope?.rootKey ? [scope.rootKey] : Object.keys(byRoot);
  for (const key of rootKeys) {
    const slice = byRoot[key];
    if (!slice) continue;
    if (scope?.workspaceId && slice.workspaceId !== scope.workspaceId) {
      continue;
    }
    for (const tab of slice.tabs) {
      if (!tab.dirty) continue;
      entries.push({
        rootKey: slice.rootKey || key,
        workspaceId: slice.workspaceId,
        worktreePath: slice.worktreePath,
        executionRootKey: slice.executionRootKey,
        workspaceName: slice.workspaceName,
        relativePath: tab.relativePath,
        hasConflict: tab.editState.kind === "conflict",
        missingOnDisk: tab.editState.kind === "missing",
      });
    }
  }
  return entries;
}

// Derives host-compatible `UnsavedFileBufferSummary[]` records scoped to one root, one workspace, or all workspaces.
export function deriveUnsavedFileSummaries(
  byRoot: Record<string, WorkspaceFileEditorSlice>,
  scope?: EditorDirtyScope,
): UnsavedFileBufferSummary[] {
  return collectDirtyEditorTabEntries(byRoot, scope).map((entry) => ({
    workspaceId: entry.workspaceId,
    worktreePath: entry.worktreePath,
    executionRootKey: entry.executionRootKey,
    workspaceName: entry.workspaceName,
    relativePath: entry.relativePath,
    hasConflict: entry.hasConflict,
    missingOnDisk: entry.missingOnDisk,
  }));
}
