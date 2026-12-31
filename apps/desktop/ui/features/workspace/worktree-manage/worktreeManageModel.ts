/**
 * Pure domain helpers for Managed Worktrees management dialog action eligibility and
 * force-confirmation gating; re-exports shared worktree formatting, blocker keys, and events.
 */

import type {
  ManagedWorktreeInfo,
  WorktreeBranchRetentionReason,
  WorktreeDirtySummary,
  WorktreeStartRefsResult,
} from "@pamu/contracts";
import {
  formatWorktreeLabelParts,
  worktreeBlockerTranslationKey,
} from "@/features/workspace/worktreeShared";
import type { TranslationKey } from "@/i18n";

export { worktreeBlockerTranslationKey };

export type BulkCleanupCandidateKind = "merged" | "unlinked" | "missing";

export type BulkCleanupSkippedKind =
  "dirty" | "locked" | "submodules" | "probe_pending";

export interface BulkCleanupPlan {
  eligible: Array<{
    worktree: ManagedWorktreeInfo;
    kind: BulkCleanupCandidateKind;
  }>;
  skipped: Array<{
    worktree: ManagedWorktreeInfo;
    kind: BulkCleanupSkippedKind;
  }>;
}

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

// Returns whether a managed worktree row is eligible for the inline local Merge-back workflow.
export function isWorktreeMergeable(
  worktree: Pick<ManagedWorktreeInfo, "health" | "branch" | "mergedIntoTarget">,
): boolean {
  if (worktree.health !== "ready" && worktree.health !== "orphan") {
    return false;
  }
  if (!worktree.branch || worktree.mergedIntoTarget) {
    return false;
  }
  return true;
}

// Classifies managed worktrees into safe bulk-cleanup candidates and protected skipped items.
export function classifyBulkCleanupCandidates(
  worktrees: readonly ManagedWorktreeInfo[],
): BulkCleanupPlan {
  const eligible: BulkCleanupPlan["eligible"] = [];
  const skipped: BulkCleanupPlan["skipped"] = [];

  for (const worktree of worktrees) {
    if (
      worktree.health === "creating" ||
      worktree.health === "crash_leftover"
    ) {
      continue;
    }
    if (worktree.health === "missing" || worktree.prunable) {
      if (worktree.locked) {
        skipped.push({ worktree, kind: "locked" });
      } else {
        eligible.push({ worktree, kind: "missing" });
      }
      continue;
    }

    const isMerged = worktree.mergedIntoTarget;
    const isUnlinked = worktree.health === "orphan";
    if (!isMerged && !isUnlinked) continue;

    if (worktree.probePending) {
      skipped.push({ worktree, kind: "probe_pending" });
    } else if (worktree.dirty?.isDirty) {
      skipped.push({ worktree, kind: "dirty" });
    } else if (worktree.locked) {
      skipped.push({ worktree, kind: "locked" });
    } else if (worktree.hasSubmodules) {
      skipped.push({ worktree, kind: "submodules" });
    } else {
      eligible.push({
        worktree,
        kind: isMerged ? "merged" : "unlinked",
      });
    }
  }

  return { eligible, skipped };
}

// Resolves selectable local target branches and the preferred default target for one worktree branch.
export function resolveMergeTargetOptions(
  startRefs: WorktreeStartRefsResult | null,
  sourceBranch: string | null,
): { options: string[]; defaultTarget: string } {
  const seen = new Set<string>();
  const options: string[] = [];
  for (const branch of startRefs?.localBranches ?? []) {
    if (!branch || branch === sourceBranch || seen.has(branch)) continue;
    seen.add(branch);
    options.push(branch);
  }
  const headBranch = startRefs?.head?.branch ?? null;
  if (headBranch && headBranch !== sourceBranch && !seen.has(headBranch)) {
    options.unshift(headBranch);
    seen.add(headBranch);
  }
  const defaultTarget =
    (headBranch && seen.has(headBranch) ? headBranch : null) ??
    (seen.has("main") ? "main" : null) ??
    (seen.has("master") ? "master" : null) ??
    options[0] ??
    "";
  return { options, defaultTarget };
}
