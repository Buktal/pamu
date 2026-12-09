/**
 * Boundary validation and controller state model for Settings -> General managed worktree directory.
 * Mirrors Rust `core/runtime/src/workspace/worktree_roots.rs::normalize_and_validate_worktrees_directory`
 * and `MAX_WORKTREE_DIRECTORY_CHARS`.
 */
import {
  MAX_WORKTREE_DIRECTORY_CHARS,
  type ManagedWorktreeRootsInfo,
} from "@pamu/contracts";
import { normalizePathInput } from "@/agent/shell";

export type WorktreesDirectoryValidationErrorReason =
  | "controlChars"
  | "tooLong"
  | "notAbsolute"
  | "parentTraversal"
  | "filesystemRoot";

export type WorktreesDirectoryErrorKey =
  | "settings.general.worktreesDirectory.errorControlChars"
  | "settings.general.worktreesDirectory.errorTooLong"
  | "settings.general.worktreesDirectory.errorNotAbsolute"
  | "settings.general.worktreesDirectory.errorParentTraversal"
  | "settings.general.worktreesDirectory.errorFilesystemRoot"
  | "settings.general.worktreesDirectory.errorSaveFailed";

export type WorktreesDirectoryValidationResult =
  | {
      ok: true;
      value: string | null;
    }
  | {
      ok: false;
      reason: WorktreesDirectoryValidationErrorReason;
      errorKey: Exclude<
        WorktreesDirectoryErrorKey,
        "settings.general.worktreesDirectory.errorSaveFailed"
      >;
    };

export interface WorktreesDirectorySettingState {
  draft: string;
  savedDirectory: string | null;
  isDirty: boolean;
  saving: boolean;
  picking: boolean;
  loadingInfo: boolean;
  info: ManagedWorktreeRootsInfo | null;
  errorKey: WorktreesDirectoryErrorKey | null;
  savedNotice: boolean;
}

export interface WorktreesDirectorySettingDeps {
  getSavedDirectory: () => string | null;
  saveDirectory: (directory: string | null) => Promise<boolean>;
  getWorktreesDirectoryInfo: () => Promise<ManagedWorktreeRootsInfo>;
  pickWorktreesDirectory: () => Promise<string | null>;
}

export interface WorktreesDirectorySettingController {
  getState: () => WorktreesDirectorySettingState;
  subscribe: (listener: () => void) => () => void;
  setDraft: (value: string) => void;
  syncSavedDirectory: (savedDirectory: string | null) => void;
  refreshInfo: () => Promise<ManagedWorktreeRootsInfo | null>;
  save: () => Promise<boolean>;
  browse: () => Promise<boolean>;
  resetToDefault: () => Promise<boolean>;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: Intentionally rejects NUL and ASCII control characters matching Rust `char::is_control()`.
const INVALID_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PREFIX = /^(?:\\\\|\/\/)/;

// Checks whether a normalized non-empty path is absolute on POSIX or Windows (drive-rooted or UNC).
function isAbsolutePathInput(pathStr: string): boolean {
  if (WINDOWS_DRIVE_ABSOLUTE.test(pathStr)) {
    return true;
  }
  if (WINDOWS_UNC_PREFIX.test(pathStr)) {
    const rest = pathStr.slice(2).replace(/\\/g, "/");
    const segments = rest.split("/").filter((part) => part.length > 0);
    return segments.length >= 2;
  }
  return pathStr.startsWith("/");
}

// Checks whether a path contains any parent-directory traversal (`..`) segment.
function hasParentTraversalSegment(pathStr: string): boolean {
  return pathStr.split(/[\\/]+/).some((segment) => segment === "..");
}

// Checks whether a path points to a POSIX root (`/`), Windows drive root (`C:\`), or UNC share root (`\\server\share`).
function isFilesystemRootPath(pathStr: string): boolean {
  if (WINDOWS_UNC_PREFIX.test(pathStr)) {
    const rest = pathStr.slice(2).replace(/\\/g, "/");
    const segments = rest.split("/").filter((part) => part.length > 0);
    return segments.length <= 2;
  }
  if (WINDOWS_DRIVE_ABSOLUTE.test(pathStr)) {
    const remainder = pathStr.slice(2).replace(/[\\/]+/g, "");
    return remainder.length === 0;
  }
  return /^\/+$/.test(pathStr);
}

// Trims trailing path separators from a validated non-root path matching Rust `trim_non_root_trailing_separators`.
function trimTrailingSeparators(pathStr: string): string {
  const trimmed = pathStr.replace(/[\\/]+$/, "");
  return trimmed.length > 0 ? trimmed : pathStr;
}

// Validates and normalizes an optional managed worktree root directory against Rust boundary rules.
export function validateWorktreesDirectoryInput(
  raw: string,
): WorktreesDirectoryValidationResult {
  if (raw.includes("\0")) {
    return {
      ok: false,
      reason: "controlChars",
      errorKey: "settings.general.worktreesDirectory.errorControlChars",
    };
  }

  const normalized = normalizePathInput(raw);
  if (normalized === null) {
    return { ok: true, value: null };
  }

  if (INVALID_CONTROL_CHARS.test(normalized)) {
    return {
      ok: false,
      reason: "controlChars",
      errorKey: "settings.general.worktreesDirectory.errorControlChars",
    };
  }

  // Count Unicode scalar values to match Rust `str::chars().count()` exactly.
  if (Array.from(normalized).length > MAX_WORKTREE_DIRECTORY_CHARS) {
    return {
      ok: false,
      reason: "tooLong",
      errorKey: "settings.general.worktreesDirectory.errorTooLong",
    };
  }

  if (!isAbsolutePathInput(normalized)) {
    return {
      ok: false,
      reason: "notAbsolute",
      errorKey: "settings.general.worktreesDirectory.errorNotAbsolute",
    };
  }

  if (hasParentTraversalSegment(normalized)) {
    return {
      ok: false,
      reason: "parentTraversal",
      errorKey: "settings.general.worktreesDirectory.errorParentTraversal",
    };
  }

  if (isFilesystemRootPath(normalized)) {
    return {
      ok: false,
      reason: "filesystemRoot",
      errorKey: "settings.general.worktreesDirectory.errorFilesystemRoot",
    };
  }

  return { ok: true, value: trimTrailingSeparators(normalized) };
}

// Determines whether a draft value differs from the persisted setting after safe normalization.
function computeIsDirty(draft: string, savedDirectory: string | null): boolean {
  const checked = validateWorktreesDirectoryInput(draft);
  return checked.ok ? checked.value !== savedDirectory : true;
}

// Builds the initial controller state snapshot from the currently saved setting.
function createInitialState(
  initialSaved: string | null,
): WorktreesDirectorySettingState {
  return {
    draft: initialSaved ?? "",
    savedDirectory: initialSaved,
    isDirty: false,
    saving: false,
    picking: false,
    loadingInfo: false,
    info: null,
    errorKey: null,
    savedNotice: false,
  };
}

// Produces the rollback state patch when host settings persistence fails or rejects.
function buildSaveFailurePatch(
  draft: string,
  currentSaved: string | null,
): Partial<WorktreesDirectorySettingState> {
  return {
    saving: false,
    savedDirectory: currentSaved,
    isDirty: computeIsDirty(draft, currentSaved),
    errorKey: "settings.general.worktreesDirectory.errorSaveFailed",
    savedNotice: false,
  };
}

// Handles native folder picking, client validation, and immediate persistence for one picked directory.
async function runBrowseFlow(params: {
  deps: WorktreesDirectorySettingDeps;
  getState: () => WorktreesDirectorySettingState;
  updateState: (partial: Partial<WorktreesDirectorySettingState>) => void;
  commitValue: (
    value: string | null,
    nextDraftOnSuccess: string,
  ) => Promise<boolean>;
}): Promise<boolean> {
  const { deps, getState, updateState, commitValue } = params;
  if (getState().saving || getState().picking) return false;
  updateState({ picking: true, errorKey: null, savedNotice: false });

  let picked: string | null = null;
  try {
    picked = await deps.pickWorktreesDirectory();
  } catch {
    updateState({
      picking: false,
      errorKey: "settings.general.worktreesDirectory.errorSaveFailed",
    });
    return false;
  }

  updateState({ picking: false });
  if (picked === null) return false;

  const validated = validateWorktreesDirectoryInput(picked);
  if (!validated.ok) {
    updateState({
      draft: picked,
      isDirty: true,
      errorKey: validated.errorKey,
      savedNotice: false,
    });
    return false;
  }

  const nextDraft = validated.value ?? "";
  updateState({
    draft: nextDraft,
    isDirty: computeIsDirty(nextDraft, getState().savedDirectory),
  });
  return commitValue(validated.value, nextDraft);
}

// Persists one validated worktree directory override, syncing draft/saved state and refreshing host root info.
async function runCommitValidatedValue(params: {
  deps: WorktreesDirectorySettingDeps;
  getState: () => WorktreesDirectorySettingState;
  updateState: (partial: Partial<WorktreesDirectorySettingState>) => void;
  refreshInfo: () => Promise<ManagedWorktreeRootsInfo | null>;
  value: string | null;
  nextDraftOnSuccess: string;
}): Promise<boolean> {
  const {
    deps,
    getState,
    updateState,
    refreshInfo,
    value,
    nextDraftOnSuccess,
  } = params;
  updateState({ saving: true, errorKey: null, savedNotice: false });
  try {
    const ok = await deps.saveDirectory(value);
    const currentSaved = deps.getSavedDirectory();
    if (!ok) {
      updateState(buildSaveFailurePatch(getState().draft, currentSaved));
      return false;
    }
    updateState({
      saving: false,
      savedDirectory: currentSaved,
      draft: nextDraftOnSuccess,
      isDirty: false,
      errorKey: null,
      savedNotice: true,
    });
    await refreshInfo();
    return true;
  } catch {
    updateState(
      buildSaveFailurePatch(getState().draft, deps.getSavedDirectory()),
    );
    return false;
  }
}

// Creates a framework-agnostic controller coordinating directory validation, native picking, save/rollback, and info refresh.
export function createWorktreesDirectorySettingController(
  deps: WorktreesDirectorySettingDeps,
): WorktreesDirectorySettingController {
  let state = createInitialState(deps.getSavedDirectory());
  let infoRequestSeq = 0;
  const listeners = new Set<() => void>();

  // Applies a partial state update and notifies subscribed views.
  const updateState = (
    partial: Partial<WorktreesDirectorySettingState>,
  ): void => {
    state = { ...state, ...partial };
    for (const listener of listeners) {
      listener();
    }
  };

  // Refreshes effective and historical managed worktree root info from the host, dropping stale responses.
  const refreshInfo = async (): Promise<ManagedWorktreeRootsInfo | null> => {
    const seq = ++infoRequestSeq;
    updateState({ loadingInfo: true });
    try {
      const info = await deps.getWorktreesDirectoryInfo();
      if (seq === infoRequestSeq) {
        updateState({ info, loadingInfo: false });
      }
      return info;
    } catch {
      if (seq === infoRequestSeq) {
        updateState({ loadingInfo: false });
      }
      return null;
    }
  };

  // Persists one validated worktree directory override through the shared commit runner.
  const commitValidatedValue = (
    value: string | null,
    nextDraftOnSuccess: string,
  ): Promise<boolean> =>
    runCommitValidatedValue({
      deps,
      getState: () => state,
      updateState,
      refreshInfo,
      value,
      nextDraftOnSuccess,
    });

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setDraft: (value) => {
      updateState({
        draft: value,
        isDirty: computeIsDirty(value, state.savedDirectory),
        errorKey: null,
        savedNotice: false,
      });
    },
    syncSavedDirectory: (savedDirectory) => {
      if (savedDirectory === state.savedDirectory) return;
      const nextDraft = state.isDirty ? state.draft : (savedDirectory ?? "");
      updateState({
        savedDirectory,
        draft: nextDraft,
        isDirty: computeIsDirty(nextDraft, savedDirectory),
      });
    },
    refreshInfo,
    save: async () => {
      if (state.saving || state.picking) return false;
      const validated = validateWorktreesDirectoryInput(state.draft);
      if (!validated.ok) {
        updateState({ errorKey: validated.errorKey, savedNotice: false });
        return false;
      }
      return commitValidatedValue(validated.value, validated.value ?? "");
    },
    browse: () =>
      runBrowseFlow({
        deps,
        getState: () => state,
        updateState,
        commitValue: commitValidatedValue,
      }),
    resetToDefault: async () => {
      if (state.saving || state.picking) return false;
      return commitValidatedValue(null, "");
    },
  };
}
