/**
 * Boundary validation and controller binding for Settings -> General managed worktree directory.
 * Mirrors Rust `core/runtime/src/workspace/worktree_roots.rs::normalize_and_validate_worktrees_directory`
 * and `MAX_WORKTREE_DIRECTORY_CHARS`.
 */
import {
  MAX_WORKTREE_DIRECTORY_CHARS,
  type ManagedWorktreeRootsInfo,
} from "@pamu/contracts";
import {
  getWorktreesDirectoryInfo,
  pickWorkspaceDirectory,
} from "@/agent/shell";
import { normalizePathInput, useSettingsStore } from "@/state";
import {
  createPathSettingController,
  type PathSettingController,
  type PathSettingState,
} from "./pathSettingController";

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

export type WorktreesDirectorySettingState = PathSettingState<
  ManagedWorktreeRootsInfo,
  WorktreesDirectoryErrorKey
>;

export type WorktreesDirectorySettingController = PathSettingController<
  ManagedWorktreeRootsInfo,
  WorktreesDirectoryErrorKey
>;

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

// Strips a trailing `.pamu/worktrees` suffix so picking the derived root resolves to its base folder.
function stripWorktreesSuffix(pathStr: string): string {
  return pathStr.replace(/[\\/]\.pamu[\\/]worktrees$/i, "");
}

// Normalizes a base directory path for equality comparisons against the host default root.
function normalizeComparableBasePath(raw: string): string {
  const cleaned = stripWorktreesSuffix(trimTrailingSeparators(raw));
  if (/^(?:[A-Za-z]:|\\\\)/.test(cleaned)) {
    return cleaned.replace(/\//g, "\\").toLowerCase();
  }
  return cleaned;
}

// Validates and normalizes an optional managed worktree root directory against Rust boundary rules.
export function validateWorktreesDirectoryInput(
  raw: string,
  defaultBaseDirectory?: string | null,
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

  const withoutSuffix = stripWorktreesSuffix(
    trimTrailingSeparators(normalized),
  );
  if (withoutSuffix.length === 0 || /^[A-Za-z]:$/.test(withoutSuffix)) {
    return {
      ok: false,
      reason: "filesystemRoot",
      errorKey: "settings.general.worktreesDirectory.errorFilesystemRoot",
    };
  }
  if (isFilesystemRootPath(withoutSuffix)) {
    return {
      ok: false,
      reason: "filesystemRoot",
      errorKey: "settings.general.worktreesDirectory.errorFilesystemRoot",
    };
  }

  const normalizedDefault = defaultBaseDirectory
    ? normalizePathInput(defaultBaseDirectory)
    : null;
  if (
    normalizedDefault &&
    normalizeComparableBasePath(withoutSuffix) ===
      normalizeComparableBasePath(normalizedDefault)
  ) {
    return { ok: true, value: null };
  }

  return { ok: true, value: withoutSuffix };
}

// Creates a framework-agnostic controller coordinating directory validation, native picking, save/rollback, and info refresh.
export function createWorktreesDirectorySettingController(): WorktreesDirectorySettingController {
  let defaultBaseDir: string | null = null;
  return createPathSettingController<
    ManagedWorktreeRootsInfo,
    WorktreesDirectoryErrorKey
  >({
    readSaved: () => useSettingsStore.getState().settings.worktreesDirectory,
    validate: (raw) => validateWorktreesDirectoryInput(raw, defaultBaseDir),
    persist: (value) =>
      useSettingsStore.getState().setWorktreesDirectory(value),
    pickPath: pickWorkspaceDirectory,
    loadInfo: async () => {
      const info = await getWorktreesDirectoryInfo();
      defaultBaseDir = info.defaultBaseDirectory;
      return info;
    },
    saveFailedErrorKey: "settings.general.worktreesDirectory.errorSaveFailed",
    commitOnPick: false,
  });
}
