/**
 * Pure domain types, capacity upper bounds, edit-eligibility rules, UTF-8 byte sizing,
 * and structured Pamu Error ID parsing for the multi-file workspace editor store and UI.
 */
import {
  type CommandFailureCode,
  type UnsavedFileBufferSummary,
  WORKSPACE_EDIT_MAX_BYTES,
  type WorkspaceFileConflictDiskContent,
  type WorkspaceFilePathChangeReason,
  type WorkspaceFilePreview,
  type WorkspaceFileWriteResult,
  type WorkspaceLineEnding,
  type WriteWorkspaceFileRequest,
} from "@pamu/contracts";
import { hasCommandFailureCode } from "@/agent/errors";
import {
  formatCommandFailureParts,
  type TranslationKey,
  type TranslationParams,
} from "@/i18n";
import type { ExecutionRootTarget } from "@/lib/executionRoot";
import { utf8ByteLength } from "@/lib/utils";
import {
  classifyWorkspaceFilePreview,
  type PreviewViewMode,
  sanitizePreviewErrorMessage,
} from "../file-preview/filePreviewModel";
import type { SaveQueueOptions } from "./fileSaveQueue";

/** Hard upper bound on simultaneously open file tabs per execution root (ADR 0011). */
export const MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT = 16;

/** Hard upper bound on combined UTF-8 dirty edit buffer bytes per execution root (16 MiB, ADR 0011). */
export const MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT = 16 * 1024 * 1024;

export type FileTabMode = "preview" | "edit";

export type FileEditIneligibleReason =
  | "no_preview"
  | "binary"
  | "image"
  | "too_large_image"
  | "truncated"
  | "exceeds_edit_limit"
  | "missing_revision"
  | "rendered_mode";

export type FileEditEligibility =
  | { editable: true }
  | { editable: false; reason: FileEditIneligibleReason };

export type FileEditorLimitReason =
  | "all_tabs_dirty"
  | "dirty_budget_exceeded"
  | "file_too_large_for_edit";

export interface FileEditorNotice {
  kind: FileEditorLimitReason;
  messageKey: TranslationKey;
  params?: TranslationParams;
}

export interface FileSaveErrorInfo {
  message: string;
  errorId: string | null;
  code: CommandFailureCode | null;
}

export interface FileTabConflictState {
  currentRevision: string;
  currentByteLength: number;
  currentModifiedUnixMs: number | null;
  diskContent: WorkspaceFileConflictDiskContent;
  detectedAt: number;
  showingDiff: boolean;
}

export interface FileTabPathChangeState {
  reason: WorkspaceFilePathChangeReason;
  detectedAt: number;
}

/** Discriminated edit, save, conflict, and disk path-change lifecycle for one workspace file tab. */
export type FileTabEditState =
  | { readonly kind: "clean" }
  | { readonly kind: "dirty"; readonly saving: boolean }
  | { readonly kind: "save_error"; readonly error: FileSaveErrorInfo }
  | {
      readonly kind: "conflict";
      readonly conflict: FileTabConflictState;
      readonly saving: boolean;
      readonly saveError?: FileSaveErrorInfo | null;
    }
  | {
      readonly kind: "missing";
      readonly dirty: false;
      readonly pathChange: FileTabPathChangeState;
    }
  | {
      readonly kind: "missing";
      readonly dirty: true;
      readonly pathChange: FileTabPathChangeState;
      readonly saving: boolean;
      readonly saveError?: FileSaveErrorInfo | null;
    };

/** Type-level projection coupling `editState` to read-only status fields so invalid combinations are unrepresentable. */
export type FileTabEditLifecycle =
  | {
      readonly editState: { readonly kind: "clean" };
      readonly dirty: false;
      readonly saving: false;
      readonly saveError: null;
      readonly conflict: null;
      readonly missingOnDisk: null;
    }
  | {
      readonly editState: {
        readonly kind: "dirty";
        readonly saving: boolean;
      };
      readonly dirty: true;
      readonly saving: boolean;
      readonly saveError: null;
      readonly conflict: null;
      readonly missingOnDisk: null;
    }
  | {
      readonly editState: {
        readonly kind: "save_error";
        readonly error: FileSaveErrorInfo;
      };
      readonly dirty: true;
      readonly saving: false;
      readonly saveError: FileSaveErrorInfo;
      readonly conflict: null;
      readonly missingOnDisk: null;
    }
  | {
      readonly editState: {
        readonly kind: "conflict";
        readonly conflict: FileTabConflictState;
        readonly saving: boolean;
        readonly saveError?: FileSaveErrorInfo | null;
      };
      readonly dirty: true;
      readonly saving: boolean;
      readonly saveError: FileSaveErrorInfo | null;
      readonly conflict: FileTabConflictState;
      readonly missingOnDisk: null;
    }
  | {
      readonly editState: {
        readonly kind: "missing";
        readonly dirty: false;
        readonly pathChange: FileTabPathChangeState;
      };
      readonly dirty: false;
      readonly saving: false;
      readonly saveError: null;
      readonly conflict: null;
      readonly missingOnDisk: FileTabPathChangeState;
    }
  | {
      readonly editState: {
        readonly kind: "missing";
        readonly dirty: true;
        readonly pathChange: FileTabPathChangeState;
        readonly saving: boolean;
        readonly saveError?: FileSaveErrorInfo | null;
      };
      readonly dirty: true;
      readonly saving: boolean;
      readonly saveError: FileSaveErrorInfo | null;
      readonly conflict: null;
      readonly missingOnDisk: FileTabPathChangeState;
    };

export interface WorkspaceFileTabBase {
  relativePath: string;
  preview: WorkspaceFilePreview | null;
  loading: boolean;
  previewError: string | null;
  viewMode: PreviewViewMode;
  mode: FileTabMode;
  wrapLines: boolean;
  baseContent: string | null;
  baseRevision: string | null;
  baseModifiedUnixMs: number | null;
  hasUtf8Bom: boolean;
  lineEnding: WorkspaceLineEnding;
  draftContent: string | null;
  draftByteLength: number;
  lastAccessedAt: number;
  editorResetNonce: number;
}

export type WorkspaceFileTabState = WorkspaceFileTabBase & FileTabEditLifecycle;

// Projects one canonical `FileTabEditState` variant into its coupled lifecycle fields without manual null resets.
export function buildTabEditLifecycle(
  editState: FileTabEditState,
): FileTabEditLifecycle {
  switch (editState.kind) {
    case "clean":
      return {
        editState,
        dirty: false,
        saving: false,
        saveError: null,
        conflict: null,
        missingOnDisk: null,
      };
    case "dirty":
      return {
        editState,
        dirty: true,
        saving: editState.saving,
        saveError: null,
        conflict: null,
        missingOnDisk: null,
      };
    case "save_error":
      return {
        editState,
        dirty: true,
        saving: false,
        saveError: editState.error,
        conflict: null,
        missingOnDisk: null,
      };
    case "conflict":
      return {
        editState,
        dirty: true,
        saving: editState.saving,
        saveError: editState.saveError ?? null,
        conflict: editState.conflict,
        missingOnDisk: null,
      };
    case "missing":
      if (editState.dirty) {
        return {
          editState,
          dirty: true,
          saving: editState.saving,
          saveError: editState.saveError ?? null,
          conflict: null,
          missingOnDisk: editState.pathChange,
        };
      }
      return {
        editState,
        dirty: false,
        saving: false,
        saveError: null,
        conflict: null,
        missingOnDisk: editState.pathChange,
      };
  }
}

// Applies a new `FileTabEditState` and optional base-field patch onto an immutable tab snapshot.
export function withTabEditState(
  tab: WorkspaceFileTabState,
  editState: FileTabEditState,
  patch?: Partial<WorkspaceFileTabBase>,
): WorkspaceFileTabState {
  return {
    ...tab,
    ...patch,
    ...buildTabEditLifecycle(editState),
  };
}

export interface WorkspaceFileEditorSlice {
  rootKey: string;
  workspaceId: string;
  worktreePath: string | null;
  executionRootKey: string;
  workspaceName: string | null;
  workspacePath: string | null;
  executionPath: string | null;
  tabs: WorkspaceFileTabState[];
  activeTabPath: string | null;
  notice: FileEditorNotice | null;
}

export interface WorkspaceFileEditorTransport {
  readWorkspaceFilePreview(params: {
    workspaceId: string;
    relativePath: string;
    worktreePath?: string | null;
  }): Promise<WorkspaceFilePreview>;
  writeWorkspaceFile(
    request: WriteWorkspaceFileRequest,
  ): Promise<WorkspaceFileWriteResult>;
}

export interface OpenFileTabParams {
  workspaceId: string;
  worktreePath?: string | null;
  rootKey?: string;
  executionRootKey?: string;
  workspaceName?: string | null;
  workspacePath?: string | null;
  executionPath?: string | null;
  relativePath: string;
}

/** Optional filter targeting one execution root, all roots of a workspace, or all workspaces. */
export interface EditorDirtyScope {
  workspaceId?: string;
  rootKey?: string;
}

export type OpenFileTabOutcome =
  | { opened: true; relativePath: string; evictedPath?: string }
  | { opened: false; reason: "all_tabs_dirty" };

export type EnterEditModeOutcome =
  | { ok: true }
  | { ok: false; reason: FileEditorLimitReason | "not_editable" };

export type ExitEditModeOutcome =
  | { exited: true }
  | { exited: false; reason: "dirty" };

export type SaveFileTabOutcome =
  | {
      kind: "saved";
      result: Extract<WorkspaceFileWriteResult, { kind: "saved" }>;
    }
  | {
      kind: "conflict";
      result: Extract<WorkspaceFileWriteResult, { kind: "conflict" }>;
    }
  | {
      kind: "path_changed";
      result: Extract<WorkspaceFileWriteResult, { kind: "path_changed" }>;
    }
  | { kind: "error"; error: FileSaveErrorInfo }
  | { kind: "noop" };

export interface FailedEditorSaveTarget {
  workspaceId: string;
  worktreePath: string | null;
  rootKey: string;
  executionRootKey: string;
  relativePath: string;
}

export type SaveAllDirtyTabsOutcome =
  | { ok: true; savedCount: number }
  | {
      ok: false;
      savedCount: number;
      failedTab: FailedEditorSaveTarget;
      outcome: Exclude<SaveFileTabOutcome, { kind: "saved" | "noop" }>;
    };

export interface WorkspaceFileEditorStoreState {
  fileTreeCollapsed: boolean;
  byRoot: Record<string, WorkspaceFileEditorSlice>;
  toggleFileTreeCollapsed: () => void;
  setFileTreeCollapsed: (collapsed: boolean) => void;
  setExecutionRootMetadata: (root: ExecutionRootTarget) => void;
  openFileTab: (params: OpenFileTabParams) => Promise<OpenFileTabOutcome>;
  selectTab: (rootKey: string, relativePath: string) => void;
  closeTab: (rootKey: string, relativePath: string) => void;
  closeExecutionRootTabs: (rootKey: string) => void;
  closeWorkspaceTabs: (workspaceId: string) => void;
  setTabViewMode: (
    rootKey: string,
    relativePath: string,
    viewMode: PreviewViewMode,
  ) => void;
  toggleTabWrapLines: (rootKey: string, relativePath: string) => void;
  enterEditMode: (
    rootKey: string,
    relativePath: string,
  ) => EnterEditModeOutcome;
  updateDraftContent: (
    rootKey: string,
    relativePath: string,
    content: string,
  ) => boolean;
  saveTab: (
    rootKey: string,
    relativePath: string,
    options?: SaveQueueOptions,
  ) => Promise<SaveFileTabOutcome>;
  discardTabChanges: (rootKey: string, relativePath: string) => Promise<void>;
  exitEditMode: (
    rootKey: string,
    relativePath: string,
    options?: { discardDirty?: boolean },
  ) => ExitEditModeOutcome;
  dismissSaveError: (rootKey: string, relativePath: string) => void;
  dismissNotice: (rootKey: string) => void;
  refreshTabFromDisk: (
    rootKey: string,
    relativePath: string,
    options?: { silent?: boolean; forceClean?: boolean },
  ) => Promise<void>;
  recheckExecutionRootTabsFromDisk: (
    rootKey: string,
    filterPaths?: readonly string[],
  ) => Promise<void>;
  applyExternalConflict: (
    rootKey: string,
    relativePath: string,
    conflict: Omit<FileTabConflictState, "detectedAt" | "showingDiff">,
  ) => void;
  applyExternalPathChange: (
    rootKey: string,
    relativePath: string,
    reason: WorkspaceFilePathChangeReason,
  ) => void;
  setTabShowingConflictDiff: (
    rootKey: string,
    relativePath: string,
    showingDiff: boolean,
  ) => void;
  adoptDiskVersion: (
    rootKey: string,
    relativePath: string,
    preview: WorkspaceFilePreview,
  ) => void;
  resolveConflictWithDisk: (
    rootKey: string,
    relativePath: string,
  ) => Promise<void>;
  overwriteConflictWithDraft: (
    rootKey: string,
    relativePath: string,
  ) => Promise<SaveFileTabOutcome>;
  recreateMissingFileFromDraft: (
    rootKey: string,
    relativePath: string,
  ) => Promise<SaveFileTabOutcome>;
  saveAllDirtyTabs: (
    scope?: EditorDirtyScope,
  ) => Promise<SaveAllDirtyTabsOutcome>;
  discardAllDirtyTabs: (scope?: EditorDirtyScope) => void;
  getDirtyPathsForRoot: (rootKey: string) => string[];
  getOpenAndDirtyPathsForRoot: (rootKey: string) => string[];
  getTotalDirtyBytesForRoot: (rootKey: string) => number;
  getUnsavedFileSummaries: (
    scope?: EditorDirtyScope,
  ) => UnsavedFileBufferSummary[];
  resetForTests: () => void;
}

// Evaluates whether a loaded file preview and current view mode satisfy the 2 MiB UTF-8 edit gate.
export function getFileEditEligibility(
  preview: WorkspaceFilePreview | null,
  viewMode: PreviewViewMode,
): FileEditEligibility {
  if (!preview) {
    return { editable: false, reason: "no_preview" };
  }
  if (preview.kind === "binary") {
    return { editable: false, reason: "binary" };
  }
  if (preview.kind === "image") {
    return { editable: false, reason: "image" };
  }
  if (preview.kind === "too_large_image") {
    return { editable: false, reason: "too_large_image" };
  }
  if (preview.truncated) {
    return { editable: false, reason: "truncated" };
  }
  if (preview.byteLength > WORKSPACE_EDIT_MAX_BYTES) {
    return { editable: false, reason: "exceeds_edit_limit" };
  }
  if (!preview.revision) {
    return { editable: false, reason: "missing_revision" };
  }

  const classified = classifyWorkspaceFilePreview(preview);
  if (
    (classified.kind === "markdown" || classified.kind === "svg") &&
    viewMode === "rendered"
  ) {
    return { editable: false, reason: "rendered_mode" };
  }

  return { editable: true };
}

// Measures the exact UTF-8 byte length of an in-memory text buffer.
export const measureUtf8ByteLength = utf8ByteLength;

// Compares two editor text buffers while normalizing CRLF and LF line endings so undo restores clean state.
export function areEditorContentsEquivalent(
  left: string,
  right: string,
): boolean {
  if (left === right) return true;
  return left.replace(/\r\n/g, "\n") === right.replace(/\r\n/g, "\n");
}

// Counts display lines in an edited UTF-8 text string consistently with backend preview line counts.
export function countEditorTextLines(text: string): number {
  if (text.length === 0) return 0;
  return text
    .split(/\r?\n/)
    .filter((_, idx, arr) => idx < arr.length - 1 || Boolean(arr[idx])).length;
}

// Parses a save rejection into sanitized localized copy, optional failure code, and traceable Pamu Error ID.
export function parseFileSaveError(
  error: unknown,
  workspacePath?: string | null,
): FileSaveErrorInfo {
  const { message, errorId, code } = formatCommandFailureParts(error);
  const rawBody = message ?? String(error ?? "").trim();
  const sanitized = sanitizePreviewErrorMessage(rawBody, workspacePath);
  return {
    message: sanitized || rawBody,
    errorId,
    code,
  };
}

// Classifies a preview read error into a structured disk path-change reason via typed CommandFailureCode.
export function classifyPreviewPathChangeError(
  error: unknown,
): WorkspaceFilePathChangeReason | null {
  if (hasCommandFailureCode(error, "workspace_path_not_file")) {
    return "replaced_by_directory";
  }
  if (hasCommandFailureCode(error, "workspace_entry_not_found")) {
    return "deleted";
  }
  return null;
}
