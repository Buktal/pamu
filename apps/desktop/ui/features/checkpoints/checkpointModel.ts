/**
 * Pure presentation and operational-guard model for workspace checkpoints.
 * Encapsulates turn-card visibility, calm status badge mapping, restore availability and disabled
 * tooltip reasons, file change kind badges, path splitting, and bounded `<CodeView>` diff classification.
 */
import {
  CHECKPOINT_DIFF_MAX_BYTES,
  type CheckpointDiffResult,
  type CheckpointFileChangeKind,
  type CheckpointFileSummary,
  type CheckpointStatus,
  type TurnCheckpointSummary,
  type TurnStatus,
} from "@pamu/contracts";
import type { FileDiffMetadata } from "@pierre/diffs";
import { isTurnStatusActive } from "@/agent/projection";
import {
  countDiffLines,
  countTextLines,
  HIGH_LINE_COUNT_THRESHOLD,
  parsePatchForCodeView,
  resolveCodeViewTokenizeMaxLength,
} from "@/components/code-view/codeViewModel";
import type { StatusBadgeTone } from "@/components/StatusBadge";
import { isTranslationKey, type TranslationKey } from "@/i18n";

export interface CheckpointStatusBadgeMeta {
  labelKey: TranslationKey;
  tone: StatusBadgeTone;
}

export type CheckpointRestoreDisabledReason =
  | "already_restored"
  | "pruned"
  | "skipped_timeout"
  | "capture_error"
  | "checkpoint_unavailable"
  | "thread_archived"
  | "workspace_missing"
  | "worktree_unavailable"
  | "restore_in_progress"
  | "interrupted_restore_pending"
  | "pending_interaction"
  | "turn_queued"
  | "turn_active"
  | "write_lease_busy";

export interface CheckpointRestoreContext {
  isArchived?: boolean;
  workspaceMissing?: boolean;
  worktreeMissing?: boolean;
  hasInterruptedRestore?: boolean;
  hasPendingInteraction?: boolean;
  activeTurnStatus?: TurnStatus | null;
  writeLeaseBusy?: boolean;
  restoreInProgress?: boolean;
}

export interface CheckpointRestoreAvailability {
  canRestore: boolean;
  disabledReason: CheckpointRestoreDisabledReason | null;
  tooltipKey: TranslationKey | null;
}

export interface CheckpointFileKindBadgeMeta {
  letter: string;
  colorClass: string;
  labelKey: TranslationKey;
}

export type ClassifiedCheckpointDiff =
  | {
      kind: "binary";
      path: string | null;
    }
  | {
      kind: "truncated";
      path: string | null;
      previewText: string;
      totalBytes: number;
      limitBytes: number;
    }
  | {
      kind: "empty";
      path: string | null;
    }
  | {
      kind: "code_diff";
      path: string | null;
      fileDiffs: FileDiffMetadata[];
      rawPatch: string;
      totalLines: number;
      highLineMode: boolean;
    }
  | {
      kind: "raw_fallback";
      path: string | null;
      text: string;
      totalLines: number;
    };

const VISIBLE_CHECKPOINT_STATUSES = new Set<CheckpointStatus>([
  "ready",
  "restored",
  "partially_restored",
  "pruned",
  "skipped_timeout",
  "error",
]);

const DISABLED_TOOLTIP_KEYS: Readonly<
  Record<CheckpointRestoreDisabledReason, TranslationKey>
> = {
  already_restored: "checkpoints.disabledAlreadyRestored",
  pruned: "checkpoints.disabledPruned",
  skipped_timeout: "checkpoints.disabledSkippedTimeout",
  capture_error: "checkpoints.disabledCaptureError",
  checkpoint_unavailable: "checkpoints.disabledCheckpointUnavailable",
  thread_archived: "checkpoints.disabledThreadArchived",
  workspace_missing: "checkpoints.disabledWorkspaceMissing",
  worktree_unavailable: "checkpoints.disabledWorktreeUnavailable",
  restore_in_progress: "checkpoints.disabledRestoreInProgress",
  interrupted_restore_pending: "checkpoints.disabledInterruptedRestorePending",
  pending_interaction: "checkpoints.disabledPendingInteraction",
  turn_queued: "checkpoints.disabledTurnQueued",
  turn_active: "checkpoints.disabledTurnActive",
  write_lease_busy: "checkpoints.disabledWriteLeaseBusy",
};

const CAPTURE_ERROR_CODE_KEYS: Readonly<Record<string, TranslationKey>> = {
  checkpoint_baseline_timeout: "checkpoints.skippedTimeoutDetail",
  checkpoint_baseline_timeout_backoff:
    "checkpoints.skippedTimeoutBackoffDetail",
  checkpoint_capture_interrupted: "checkpoints.captureInterruptedDetail",
};

// Resolves localized empty-body diagnostic text for a checkpoint card, prioritizing `errorCode` and `status`
// before falling back to raw `errorMessage` so backend summaries never leak Chinese into `en-US`.
export function resolveCheckpointEmptyDetail(
  checkpoint: Pick<
    TurnCheckpointSummary,
    "status" | "errorCode" | "errorMessage"
  >,
  t: (key: TranslationKey) => string,
): string {
  const code = checkpoint.errorCode?.trim();
  if (code) {
    const mappedKey = CAPTURE_ERROR_CODE_KEYS[code];
    if (mappedKey) return t(mappedKey);
    const commandCodeKey = `errors.codes.${code}`;
    if (isTranslationKey(commandCodeKey)) {
      return t(commandCodeKey);
    }
  }
  if (checkpoint.status === "skipped_timeout") {
    return t("checkpoints.skippedTimeoutDetail");
  }
  if (checkpoint.status === "error") {
    if (!code && checkpoint.errorMessage?.trim()) {
      return checkpoint.errorMessage.trim();
    }
    return t("checkpoints.captureErrorDetail");
  }
  return t("checkpoints.noFilesDetail");
}

// Returns whether a turn should render the turn-end checkpoint summary card without noise.
export function isCheckpointCardVisible(
  turnStatus: TurnStatus,
  checkpoint: TurnCheckpointSummary | null | undefined,
): checkpoint is TurnCheckpointSummary {
  if (!checkpoint) return false;
  if (isTurnStatusActive(turnStatus)) return false;
  return VISIBLE_CHECKPOINT_STATUSES.has(checkpoint.status);
}

// Maps a checkpoint status to its calm semantic pill metadata, returning null for the clean `ready` state.
export function resolveCheckpointStatusBadge(
  status: CheckpointStatus,
): CheckpointStatusBadgeMeta | null {
  switch (status) {
    case "restored":
      return { labelKey: "checkpoints.statusRestored", tone: "neutral" };
    case "partially_restored":
      return {
        labelKey: "checkpoints.statusPartiallyRestored",
        tone: "warning",
      };
    case "pruned":
      return { labelKey: "checkpoints.statusPruned", tone: "neutral" };
    case "skipped_timeout":
      return { labelKey: "checkpoints.statusSkippedTimeout", tone: "warning" };
    case "error":
      return { labelKey: "checkpoints.statusError", tone: "destructive" };
    default:
      return null;
  }
}

// Builds a disabled availability result bound to its single-source bilingual tooltip key.
function blockedAvailability(
  reason: CheckpointRestoreDisabledReason,
): CheckpointRestoreAvailability {
  return {
    canRestore: false,
    disabledReason: reason,
    tooltipKey: DISABLED_TOOLTIP_KEYS[reason],
  };
}

// Evaluates whether a checkpoint's Restore action is clickable or disabled with an explicit tooltip reason.
export function resolveCheckpointRestoreAvailability(
  checkpoint: TurnCheckpointSummary,
  context: CheckpointRestoreContext,
): CheckpointRestoreAvailability {
  switch (checkpoint.status) {
    case "restored":
      return blockedAvailability("already_restored");
    case "pruned":
      return blockedAvailability("pruned");
    case "skipped_timeout":
      return blockedAvailability("skipped_timeout");
    case "error":
      return blockedAvailability("capture_error");
    case "ready":
    case "partially_restored":
      break;
    default:
      return blockedAvailability("checkpoint_unavailable");
  }

  if (context.isArchived) return blockedAvailability("thread_archived");
  if (context.workspaceMissing) return blockedAvailability("workspace_missing");
  if (context.worktreeMissing) {
    return blockedAvailability("worktree_unavailable");
  }
  if (context.restoreInProgress) {
    return blockedAvailability("restore_in_progress");
  }
  if (context.hasInterruptedRestore) {
    return blockedAvailability("interrupted_restore_pending");
  }
  if (context.hasPendingInteraction) {
    return blockedAvailability("pending_interaction");
  }
  if (context.activeTurnStatus === "queued") {
    return blockedAvailability("turn_queued");
  }
  if (
    context.activeTurnStatus != null &&
    isTurnStatusActive(context.activeTurnStatus)
  ) {
    return blockedAvailability("turn_active");
  }
  if (context.writeLeaseBusy) return blockedAvailability("write_lease_busy");

  return {
    canRestore: true,
    disabledReason: null,
    tooltipKey: null,
  };
}

// Maps a checkpoint file change kind to its compact single-letter Git badge and semantic color class.
export function getCheckpointFileKindBadge(
  kind: CheckpointFileChangeKind,
): CheckpointFileKindBadgeMeta {
  switch (kind) {
    case "added":
      return {
        letter: "A",
        colorClass: "text-git-added",
        labelKey: "checkpoints.fileKindAdded",
      };
    case "deleted":
      return {
        letter: "D",
        colorClass: "text-git-deleted",
        labelKey: "checkpoints.fileKindDeleted",
      };
    case "renamed":
      return {
        letter: "R",
        colorClass: "text-git-modified",
        labelKey: "checkpoints.fileKindRenamed",
      };
    default:
      return {
        letter: "M",
        colorClass: "text-git-modified",
        labelKey: "checkpoints.fileKindModified",
      };
  }
}

// Splits a workspace-relative path into its prominent file name and optional parent directory.
export function splitCheckpointPath(path: string): {
  fileName: string;
  parentDir: string | null;
} {
  const normalized = path.replace(/\\/g, "/").replace(/^\/+/, "");
  const slash = normalized.lastIndexOf("/");
  if (slash === -1) {
    return { fileName: normalized || path, parentDir: null };
  }
  return {
    fileName: normalized.slice(slash + 1),
    parentDir: normalized.slice(0, slash) || null,
  };
}

// Detects git binary diff headers when no unified text hunks are present.
function isBinaryDiffPayload(diff: string): boolean {
  if (diff.includes("\n@@ ") || diff.startsWith("@@ ")) return false;
  return (
    /(?:^|\n)Binary files .+ differ(?:\r?\n|$)/.test(diff) ||
    /(?:^|\n)GIT binary patch(?:\r?\n|$)/.test(diff)
  );
}

// Classifies a backend `CheckpointDiffResult` into a deterministic UI route for `<CheckpointDiffDialog>`.
export function classifyCheckpointDiff(
  result: CheckpointDiffResult,
  fileSummary?: Pick<CheckpointFileSummary, "isBinary" | "path"> | null,
  highLineThreshold: number = HIGH_LINE_COUNT_THRESHOLD,
): ClassifiedCheckpointDiff {
  const path = result.path ?? fileSummary?.path ?? null;

  if (fileSummary?.isBinary || isBinaryDiffPayload(result.diff)) {
    return { kind: "binary", path };
  }

  if (result.truncated) {
    return {
      kind: "truncated",
      path,
      previewText: result.diff,
      totalBytes: result.totalBytes,
      limitBytes: CHECKPOINT_DIFF_MAX_BYTES,
    };
  }

  if (!result.diff.trim()) {
    return { kind: "empty", path };
  }

  const parsed = parsePatchForCodeView(
    result.diff,
    `checkpoint-${result.mode}-${result.turnId}-${path ?? "all"}`,
  );
  if (parsed.kind === "raw") {
    return {
      kind: "raw_fallback",
      path,
      text: parsed.text,
      totalLines: countTextLines(parsed.text),
    };
  }

  const totalLines = parsed.files.reduce(
    (sum, entry) => sum + countDiffLines(entry),
    0,
  );
  const highLineMode =
    resolveCodeViewTokenizeMaxLength(totalLines, highLineThreshold) === 0;

  return {
    kind: "code_diff",
    path,
    fileDiffs: parsed.files,
    rawPatch: result.diff,
    totalLines,
    highLineMode,
  };
}
