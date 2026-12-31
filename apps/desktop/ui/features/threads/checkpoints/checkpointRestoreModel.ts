/**
 * Pure domain model for the checkpoint restore preview dialog.
 * Groups preview entries into `safe`, `conflicts` (`external_modified`),
 * and `unavailable`, manages selection invariants and overwrite-confirmation gates, maps backend
 * reason tags and action kinds to localized keys, detects cumulative scope availability, and
 * parses structured TOCTOU / Pamu Error ID command failures.
 */
import type {
  CheckpointFileChangeKind,
  CheckpointRestoreBlockedReason,
  CheckpointRestoreFileClassification,
  CheckpointRestoreFileReason,
  CheckpointRestorePreview,
  CheckpointRestorePreviewFile,
  CheckpointRestoreScope,
  CheckpointStatus,
  CommandFailureCode,
  Turn,
} from "@pamu/contracts";
import { hasCommandFailureCode } from "@/agent/errors";
import type { StatusBadgeTone } from "@/components/StatusBadge";
import { formatCommandFailureParts, type TranslationKey } from "@/i18n";
import { normalizeExecutionRootPathKey } from "@/lib/executionRoot";

export interface GroupedCheckpointRestoreFiles {
  safe: CheckpointRestorePreviewFile[];
  conflicts: CheckpointRestorePreviewFile[];
  unchanged: CheckpointRestorePreviewFile[];
  unavailable: CheckpointRestorePreviewFile[];
}

export interface RestoreActionBadgeMeta {
  labelKey: TranslationKey;
  tone: StatusBadgeTone;
}

export interface ParsedCheckpointError {
  message: string;
  errorId: string | null;
  code: CommandFailureCode | null;
  isConflictConfirmationRequired: boolean;
}

const BLOCKED_REASON_KEYS: Readonly<
  Record<CheckpointRestoreBlockedReason, TranslationKey>
> = {
  turn_active: "checkpoints.disabledTurnActive",
  pending_interaction: "checkpoints.disabledPendingInteraction",
  restore_in_progress: "checkpoints.disabledRestoreInProgress",
  worktree_unavailable: "checkpoints.disabledWorktreeUnavailable",
  checkpoint_unavailable: "checkpoints.disabledCheckpointUnavailable",
};

const FILE_REASON_KEYS: Readonly<
  Record<CheckpointRestoreFileReason, TranslationKey>
> = {
  modified_on_disk: "checkpoints.restoreReasonModifiedOnDisk",
  deleted_on_disk: "checkpoints.restoreReasonDeletedOnDisk",
  recreated_on_disk: "checkpoints.restoreReasonRecreatedOnDisk",
  invalid_path: "checkpoints.restoreReasonInvalidPath",
  checkpoint_ref_missing: "checkpoints.restoreReasonRefMissing",
  submodule_unsupported: "checkpoints.restoreReasonSubmoduleUnsupported",
  unreadable_disk_entry: "checkpoints.restoreReasonUnreadableDiskEntry",
  type_incompatible: "checkpoints.restoreReasonTypeIncompatible",
};

// Returns whether a preview file represents an external modification conflict.
export function isConflictClassification(
  classification: CheckpointRestoreFileClassification,
): boolean {
  return classification === "external_modified";
}

// Returns whether a preview file can be selected and expanded for inline diff inspection.
export function isSelectableRestoreFile(
  file: Pick<CheckpointRestorePreviewFile, "classification">,
): boolean {
  return (
    file.classification !== "unavailable" &&
    file.classification !== "already_at_baseline"
  );
}

// Partitions preview files into `safe`, `conflicts`, `unchanged` (`already_at_baseline`), and `unavailable`.
export function groupCheckpointRestoreFiles(
  files: readonly CheckpointRestorePreviewFile[],
): GroupedCheckpointRestoreFiles {
  const safe: CheckpointRestorePreviewFile[] = [];
  const conflicts: CheckpointRestorePreviewFile[] = [];
  const unchanged: CheckpointRestorePreviewFile[] = [];
  const unavailable: CheckpointRestorePreviewFile[] = [];
  for (const file of files) {
    if (file.classification === "safe") {
      safe.push(file);
    } else if (isConflictClassification(file.classification)) {
      conflicts.push(file);
    } else if (file.classification === "already_at_baseline") {
      unchanged.push(file);
    } else {
      unavailable.push(file);
    }
  }
  return { safe, conflicts, unchanged, unavailable };
}

// Derives the initial checked path set: `safe` files selected by default, conflict and unavailable files unchecked.
export function createDefaultRestoreSelection(
  files: readonly CheckpointRestorePreviewFile[],
): Set<string> {
  const selected = new Set<string>();
  for (const file of files) {
    if (file.classification === "safe" && file.defaultSelected) {
      selected.add(file.path);
    }
  }
  return selected;
}

// Toggles selection for a single selectable file path, ignoring `unavailable`, `already_at_baseline`, or unknown paths.
export function toggleRestoreFileSelection(
  files: readonly CheckpointRestorePreviewFile[],
  selectedPaths: ReadonlySet<string>,
  targetPath: string,
): Set<string> {
  const entry = files.find((item) => item.path === targetPath);
  if (
    !entry ||
    entry.classification === "unavailable" ||
    entry.classification === "already_at_baseline"
  ) {
    return new Set(selectedPaths);
  }
  const next = new Set(selectedPaths);
  if (next.has(targetPath)) {
    next.delete(targetPath);
  } else {
    next.add(targetPath);
  }
  return next;
}

// Selects or clears all `safe` files without altering any manually toggled conflict entries.
export function setSafeFilesSelection(
  files: readonly CheckpointRestorePreviewFile[],
  selectedPaths: ReadonlySet<string>,
  checked: boolean,
): Set<string> {
  const next = new Set(selectedPaths);
  for (const file of files) {
    if (file.classification !== "safe") continue;
    if (checked) {
      next.add(file.path);
    } else {
      next.delete(file.path);
    }
  }
  return next;
}

// Returns all currently selected paths classified as `external_modified`.
export function getSelectedConflictPaths(
  files: readonly CheckpointRestorePreviewFile[],
  selectedPaths: ReadonlySet<string>,
): string[] {
  return files
    .filter(
      (file) =>
        isConflictClassification(file.classification) &&
        selectedPaths.has(file.path),
    )
    .map((file) => file.path);
}

// Returns whether the current selection includes at least one conflict path requiring explicit overwrite confirmation.
export function requiresConflictOverwriteConfirmation(
  files: readonly CheckpointRestorePreviewFile[],
  selectedPaths: ReadonlySet<string>,
): boolean {
  return getSelectedConflictPaths(files, selectedPaths).length > 0;
}

// Evaluates whether the restore submit CTA may be enabled under preview, selection, and conflict-confirmation gates.
export function canSubmitCheckpointRestore(params: {
  preview: CheckpointRestorePreview | null;
  selectedPaths: ReadonlySet<string>;
  confirmOverwriteConflicts: boolean;
  submitting: boolean;
  loading: boolean;
  scope?: CheckpointRestoreScope;
  previewError?: ParsedCheckpointError | null;
  ignoreRestoreInProgress?: boolean;
}): boolean {
  const {
    preview,
    selectedPaths,
    confirmOverwriteConflicts,
    submitting,
    loading,
    scope,
    previewError,
    ignoreRestoreInProgress = false,
  } = params;
  if (!preview || loading || submitting || previewError != null) return false;
  if (scope !== undefined && preview.scope !== scope) return false;
  const blockedOnlyByRestore =
    ignoreRestoreInProgress && preview.blockedReason === "restore_in_progress";
  if (
    !blockedOnlyByRestore &&
    (!preview.canApply || preview.blockedReason !== null)
  ) {
    return false;
  }
  if (selectedPaths.size === 0) return false;
  if (
    requiresConflictOverwriteConfirmation(preview.files, selectedPaths) &&
    !confirmOverwriteConflicts
  ) {
    return false;
  }
  return true;
}

// Maps a turn file change kind to the concrete restore operation badge shown on each preview row.
export function getRestoreActionBadge(
  kind: CheckpointFileChangeKind,
): RestoreActionBadgeMeta {
  switch (kind) {
    case "added":
      return {
        labelKey: "checkpoints.restoreActionDeleteCreated",
        tone: "destructive",
      };
    case "deleted":
      return {
        labelKey: "checkpoints.restoreActionRestoreDeleted",
        tone: "success",
      };
    case "renamed":
      return {
        labelKey: "checkpoints.restoreActionRevertRename",
        tone: "info",
      };
    default:
      return {
        labelKey: "checkpoints.restoreActionRestoreContent",
        tone: "neutral",
      };
  }
}

// Maps a backend per-file classification and reason enum to a localized explanation key, or null for `safe` files.
export function getRestoreFileReasonKey(
  classification: CheckpointRestoreFileClassification,
  reason: CheckpointRestoreFileReason | null,
): TranslationKey | null {
  if (classification === "safe") return null;
  if (classification === "already_at_baseline") {
    return "checkpoints.restoreReasonAlreadyAtBaseline";
  }
  if (reason) {
    return FILE_REASON_KEYS[reason];
  }
  if (classification === "external_modified") {
    return "checkpoints.restoreReasonModifiedOnDisk";
  }
  return "checkpoints.restoreReasonUnavailableFallback";
}

// Maps a backend `CheckpointRestoreBlockedReason` to its localized explanation key.
export function getRestoreBlockedReasonKey(
  reason: CheckpointRestoreBlockedReason,
): TranslationKey {
  return BLOCKED_REASON_KEYS[reason];
}

// Returns whether a checkpoint status represents a restorable snapshot (parity with Rust runtime).
export function isRestorableCheckpointStatus(
  status: CheckpointStatus,
): boolean {
  return (
    status === "ready" ||
    status === "restored" ||
    status === "partially_restored"
  );
}

// Returns whether a later restorable checkpoint exists in the same execution root so cumulative scope can be offered.
export function hasLaterRestorableCheckpoint(
  turns: readonly Turn[],
  targetTurnId: string,
  executionRoot: string,
): boolean {
  const targetIdx = turns.findIndex((turn) => turn.id === targetTurnId);
  if (targetIdx === -1) return false;
  const targetRootKey = normalizeExecutionRootPathKey(executionRoot);
  for (let i = targetIdx + 1; i < turns.length; i += 1) {
    const cp = turns[i]?.checkpoint;
    if (!cp || !isRestorableCheckpointStatus(cp.status)) {
      continue;
    }
    if (normalizeExecutionRootPathKey(cp.executionRoot) === targetRootKey) {
      return true;
    }
  }
  return false;
}

// Formats a structured checkpoint failure message with an optional localized Pamu Error ID suffix.
export function formatCheckpointErrorWithId(
  message: string,
  errorIdSuffix: string | null,
): string {
  return errorIdSuffix ? `${message} (${errorIdSuffix})` : message;
}

// Parses a checkpoint preview/restore/rollback error into localized copy, optional Pamu Error ID, and TOCTOU flag.
export function parseCheckpointError(error: unknown): ParsedCheckpointError {
  const { message, errorId, code } = formatCommandFailureParts(error);
  return {
    message: message ?? (String(error ?? "").trim() || "Unknown error"),
    errorId,
    code,
    isConflictConfirmationRequired: hasCommandFailureCode(
      error,
      "checkpoint_conflict_confirmation_required",
    ),
  };
}
