/**
 * Pure domain helpers for Managed Worktrees management dialog action eligibility and
 * force-confirmation gating; re-exports shared worktree formatting, blocker keys, and events.
 */

import type {
  ManagedWorktreeInfo,
  WorktreeBranchRetentionReason,
  WorktreeDirtySummary,
} from "@pamu/contracts";
import {
  formatWorktreeLabelParts,
  worktreeBlockerTranslationKey,
} from "@/features/workspace/worktreeShared";
import type { TranslationKey } from "@/i18n";

export { worktreeBlockerTranslationKey };

export interface ForceConfirmationInput {
  health: ManagedWorktreeInfo["health"];
  dirty: WorktreeDirtySummary | null;
  locked: boolean;
  hasSubmodules: boolean;
  probePending?: boolean;
  serverRequiresForce?: boolean;
}

// Formats the concise managed worktree title (`<repoName> · <bucket>`).
export const formatManagedWorktreeLabel = formatWorktreeLabelParts;

// Returns whether a managed worktree is healthy on disk and eligible for starting a new thread.
export function isWorktreeUsableForNewThread(
  worktree: Pick<ManagedWorktreeInfo, "health">,
): boolean {
  return worktree.health === "ready" || worktree.health === "orphan";
}

// Returns whether a managed worktree row should expose the `Prune record` action (unlocked missing/prunable).
export function isWorktreePrunable(
  worktree: Pick<ManagedWorktreeInfo, "health" | "prunable" | "locked">,
): boolean {
  if (worktree.locked) return false;
  return worktree.health === "missing" || worktree.prunable;
}

// Returns whether a managed worktree row should expose the `Remove` action (kept for locked missing entries so users can force-unlock & prune).
export function isWorktreeRemovable(
  worktree: Pick<ManagedWorktreeInfo, "health" | "prunable" | "locked">,
): boolean {
  if (worktree.health === "creating") return false;
  if (worktree.health === "missing" && worktree.prunable && !worktree.locked) {
    return false;
  }
  return true;
}

// Returns whether removing a worktree requires explicit force confirmation from the user.
export function requiresWorktreeForceConfirmation(
  input: ForceConfirmationInput,
): boolean {
  return Boolean(
    input.dirty?.isDirty ||
      input.locked ||
      input.hasSubmodules ||
      input.probePending ||
      input.health === "crash_leftover" ||
      input.serverRequiresForce,
  );
}

// Maps a backend `WorktreeBranchRetentionReason` to a localized toast message key.
export function worktreeBranchRetentionReasonKey(
  reason: WorktreeBranchRetentionReason,
): TranslationKey {
  switch (reason) {
    case "checked_out_elsewhere":
      return "worktreeManage.branchRetainedCheckedOut";
    case "target_ref_unavailable":
      return "worktreeManage.branchRetainedTargetRefUnavailable";
    case "unmerged_commits":
      return "worktreeManage.branchRetainedUnmerged";
    case "delete_failed":
      return "worktreeManage.branchRetainedDeleteFailed";
  }
}
