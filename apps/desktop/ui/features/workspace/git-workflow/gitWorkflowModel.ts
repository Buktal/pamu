/**
 * Pure domain utilities for local Git branch switching, switch-assist conflict recovery,
 * commit scope summaries, submit guards, and composer-dock visibility rules.
 */
import type {
  GitBranchMutationKind,
  GitBranchMutationResult,
  GitChangeKind,
  GitDiffScope,
  GitLocalBranch,
  GitOperationInProgress,
  GitStatusSnapshot,
  GitStatusSummary,
} from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";

export interface ResolvedGitBranchLabel {
  label: string;
  isDetached: boolean;
  shortOid: string | null;
}

export interface CombinedGitChangeEntry {
  path: string;
  workspaceRelativePath: string | null;
  kind: GitChangeKind;
  additions: number;
  deletions: number;
  isBinary: boolean;
  hasStaged: boolean;
  hasUnstaged: boolean;
  preferredScope: GitDiffScope;
}

export type SwitchAssistOverwriteKind =
  | "tracked_changes_would_be_overwritten"
  | "untracked_changes_would_be_overwritten";

export interface GitSwitchAssistAffectedFile {
  path: string;
  workspaceRelativePath: string | null;
  kind: GitChangeKind;
  additions: number;
  deletions: number;
  isBinary: boolean;
}

export interface GitSwitchAssistContext {
  targetBranch: string;
  currentBranch: string | null;
  detachedHead: boolean;
  headOid: string | null;
  overwriteKind: SwitchAssistOverwriteKind;
  affectedFiles: GitSwitchAssistAffectedFile[];
  totalCommitFileCount: number;
  totalCommitAdditions: number;
  totalCommitDeletions: number;
  missingIdentity: boolean;
  hasConflicts: boolean;
  operationInProgress: GitOperationInProgress | null;
}

export interface CommitScopeSummary {
  fileCount: number;
  totalAdditions: number;
  totalDeletions: number;
  stagedCount: number;
  unstagedCount: number;
  hasUnstaged: boolean;
}

export type CommitSubmitBlockReason =
  | "pending"
  | "unavailable"
  | "conflicts_present"
  | "operation_in_progress"
  | "no_head_commit"
  | "missing_identity"
  | "no_changes"
  | "empty_message";

export interface CommitAmendEligibility {
  canAmend: boolean;
  disabledReasonKey: TranslationKey | null;
  isHeadPushed: boolean;
}

export interface CommitSubmitGuard {
  canSubmit: boolean;
  blockReason: CommitSubmitBlockReason | null;
}

// Determines whether local Git workflow controls (branch switcher, composer pill, commit action) should be shown.
export function isGitWorkflowAvailable(
  status: GitStatusSnapshot | null,
): boolean {
  return Boolean(status?.summary.available);
}

// Checks whether the repository has both Git author name and email configured for commits.
export function hasGitIdentity(summary: GitStatusSummary | null): boolean {
  return Boolean(summary?.userName?.trim() && summary?.userEmail?.trim());
}

// Resolves a compact branch name or detached HEAD short-SHA label from a Git status summary.
export function resolveGitBranchLabel(
  summary: GitStatusSummary | null,
): ResolvedGitBranchLabel {
  if (!summary) {
    return { label: "", isDetached: false, shortOid: null };
  }
  const shortOid = summary.headOid ? summary.headOid.slice(0, 7) : null;
  if (summary.detachedHead) {
    return {
      label: shortOid ?? "",
      isDetached: true,
      shortOid,
    };
  }
  const branchName = summary.currentBranch?.trim() ?? "";
  return {
    label: branchName || shortOid || "",
    isDetached: false,
    shortOid,
  };
}

// Filters local branches case-insensitively and sorts current-first, then by recent commit timestamp, then by name.
export function filterAndSortLocalBranches(
  branches: readonly GitLocalBranch[],
  query: string,
): GitLocalBranch[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filtered =
    normalizedQuery.length === 0
      ? [...branches]
      : branches.filter((branch) =>
          branch.name.toLocaleLowerCase().includes(normalizedQuery),
        );

  return filtered.sort((left, right) => {
    if (left.isCurrent !== right.isCurrent) {
      return left.isCurrent ? -1 : 1;
    }
    const leftTs = left.lastCommitTimestamp ?? 0;
    const rightTs = right.lastCommitTimestamp ?? 0;
    if (leftTs !== rightTs) {
      return rightTs - leftTs;
    }
    return left.name.localeCompare(right.name);
  });
}

// Counts unique changed file paths across both staged and unstaged lists in a status snapshot.
export function countUniqueChangedFiles(
  status: GitStatusSnapshot | null,
): number {
  if (!status?.summary.available) return 0;
  const uniquePaths = new Set<string>();
  for (const entry of status.staged) uniquePaths.add(entry.path);
  for (const entry of status.unstaged) uniquePaths.add(entry.path);
  return uniquePaths.size;
}

// Merges staged and unstaged entries by path while aggregating line stats for compact popovers and assist previews.
export function buildCombinedChangedFiles(
  status: GitStatusSnapshot | null,
): CombinedGitChangeEntry[] {
  if (!status?.summary.available) return [];
  const byPath = new Map<string, CombinedGitChangeEntry>();

  for (const entry of status.staged) {
    byPath.set(entry.path, {
      path: entry.path,
      workspaceRelativePath: entry.workspaceRelativePath,
      kind: entry.kind,
      additions: entry.additions,
      deletions: entry.deletions,
      isBinary: entry.isBinary,
      hasStaged: true,
      hasUnstaged: false,
      preferredScope: "staged",
    });
  }

  for (const entry of status.unstaged) {
    const existing = byPath.get(entry.path);
    if (!existing) {
      byPath.set(entry.path, {
        path: entry.path,
        workspaceRelativePath: entry.workspaceRelativePath,
        kind: entry.kind,
        additions: entry.additions,
        deletions: entry.deletions,
        isBinary: entry.isBinary,
        hasStaged: false,
        hasUnstaged: true,
        preferredScope: "unstaged",
      });
      continue;
    }

    byPath.set(entry.path, {
      ...existing,
      workspaceRelativePath:
        existing.workspaceRelativePath ?? entry.workspaceRelativePath,
      kind:
        entry.kind === "conflicted" || existing.kind === "conflicted"
          ? "conflicted"
          : existing.kind === entry.kind
            ? existing.kind
            : "modified",
      additions: existing.additions + entry.additions,
      deletions: existing.deletions + entry.deletions,
      isBinary: existing.isBinary || entry.isBinary,
      hasUnstaged: true,
      preferredScope: "unstaged",
    });
  }

  return Array.from(byPath.values()).sort((left, right) =>
    left.path.localeCompare(right.path),
  );
}

// Type guard identifying overwrite mutation kinds that should launch the 2-step switch-assist dialog.
export function isSwitchAssistOverwriteKind(
  kind: GitBranchMutationKind,
): kind is SwitchAssistOverwriteKind {
  return (
    kind === "tracked_changes_would_be_overwritten" ||
    kind === "untracked_changes_would_be_overwritten"
  );
}

// Builds the structured 2-step switch-assist dialog context by cross-referencing affected paths with live status.
export function buildSwitchAssistContext(params: {
  targetBranch: string;
  result: GitBranchMutationResult;
  status: GitStatusSnapshot | null;
}): GitSwitchAssistContext | null {
  if (!isSwitchAssistOverwriteKind(params.result.kind)) {
    return null;
  }

  const combined = buildCombinedChangedFiles(params.status);
  const byPath = new Map(combined.map((entry) => [entry.path, entry] as const));

  const normalizedPaths = params.result.affectedPaths
    .map((path) => path.trim())
    .filter((path) => path.length > 0);
  const uniqueAffectedPaths = Array.from(new Set(normalizedPaths));

  const affectedFiles: GitSwitchAssistAffectedFile[] =
    uniqueAffectedPaths.length > 0
      ? uniqueAffectedPaths.map((path) => {
          const matched = byPath.get(path);
          if (matched) {
            return {
              path: matched.path,
              workspaceRelativePath: matched.workspaceRelativePath,
              kind: matched.kind,
              additions: matched.additions,
              deletions: matched.deletions,
              isBinary: matched.isBinary,
            };
          }
          return {
            path,
            workspaceRelativePath: path,
            kind:
              params.result.kind === "untracked_changes_would_be_overwritten"
                ? "untracked"
                : "modified",
            additions: 0,
            deletions: 0,
            isBinary: false,
          };
        })
      : combined.map((entry) => ({
          path: entry.path,
          workspaceRelativePath: entry.workspaceRelativePath,
          kind: entry.kind,
          additions: entry.additions,
          deletions: entry.deletions,
          isBinary: entry.isBinary,
        }));

  const commitScope = computeCommitScopeSummary(params.status, true);
  const summary = params.status?.summary ?? params.result.summary;

  return {
    targetBranch: params.result.branchName?.trim() || params.targetBranch,
    currentBranch: summary.currentBranch,
    detachedHead: summary.detachedHead,
    headOid: summary.headOid,
    overwriteKind: params.result.kind,
    affectedFiles,
    totalCommitFileCount: Math.max(commitScope.fileCount, affectedFiles.length),
    totalCommitAdditions: commitScope.totalAdditions,
    totalCommitDeletions: commitScope.totalDeletions,
    missingIdentity: !hasGitIdentity(summary),
    hasConflicts: summary.conflictedCount > 0,
    operationInProgress: summary.operationInProgress,
  };
}

// Maps structured backend GitBranchMutationKind codes to localized static i18n keys.
export function resolveBranchMutationErrorKey(
  kind: GitBranchMutationKind,
): TranslationKey {
  switch (kind) {
    case "invalid_branch_name":
      return "git.errorInvalidBranchName";
    case "branch_already_exists":
      return "git.errorBranchAlreadyExists";
    case "target_branch_not_found":
      return "git.errorTargetBranchNotFound";
    case "tracked_changes_would_be_overwritten":
      return "git.errorTrackedOverwrite";
    case "untracked_changes_would_be_overwritten":
      return "git.errorUntrackedOverwrite";
    case "conflicts_present":
      return "git.errorConflictsPresent";
    case "operation_in_progress":
      return "git.errorOperationInProgress";
    case "branch_in_other_worktree":
      return "git.errorBranchInOtherWorktree";
    case "branch_not_merged":
      return "git.errorBranchNotMerged";
    case "cannot_delete_current_branch":
      return "git.errorCannotDeleteCurrentBranch";
    default:
      return "git.errorBranchMutationGeneric";
  }
}

// Chooses the default `includeUnstaged` state when opening the Commit Dialog: staged-only if staged files exist, otherwise true when only unstaged edits exist.
export function resolveDefaultIncludeUnstaged(
  status: GitStatusSnapshot | null,
): boolean {
  if (!status?.summary.available) return false;
  if (status.staged.length > 0) return false;
  return status.unstaged.length > 0;
}

// Computes exact commit file count and `+N / -M` line totals for either `stagedOnly` or `includeUnstaged`.
export function computeCommitScopeSummary(
  status: GitStatusSnapshot | null,
  includeUnstaged: boolean,
): CommitScopeSummary {
  if (!status?.summary.available) {
    return {
      fileCount: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      stagedCount: 0,
      unstagedCount: 0,
      hasUnstaged: false,
    };
  }

  const stagedCount = status.staged.length;
  const unstagedCount = status.unstaged.length;

  if (!includeUnstaged) {
    return {
      fileCount: stagedCount,
      totalAdditions: status.staged.reduce(
        (sum, entry) => sum + entry.additions,
        0,
      ),
      totalDeletions: status.staged.reduce(
        (sum, entry) => sum + entry.deletions,
        0,
      ),
      stagedCount,
      unstagedCount,
      hasUnstaged: unstagedCount > 0,
    };
  }

  const combined = buildCombinedChangedFiles(status);
  return {
    fileCount: combined.length,
    totalAdditions: combined.reduce((sum, entry) => sum + entry.additions, 0),
    totalDeletions: combined.reduce((sum, entry) => sum + entry.deletions, 0),
    stagedCount,
    unstagedCount,
    hasUnstaged: unstagedCount > 0,
  };
}

// Returns whether an in-progress Git operation can be finalized with a commit (allowing zero diff).
export function isCompletableGitOperation(
  op: GitOperationInProgress | null,
): boolean {
  return op === "merge" || op === "cherry_pick" || op === "revert";
}

// Evaluates whether amending HEAD is permitted and whether HEAD may already be pushed to upstream.
export function evaluateCommitAmendEligibility(
  summary: GitStatusSummary | null,
): CommitAmendEligibility {
  if (!summary?.available || !summary.headOid) {
    return {
      canAmend: false,
      disabledReasonKey: "git.commitAmendDisabledUnborn",
      isHeadPushed: false,
    };
  }
  if (summary.operationInProgress !== null) {
    return {
      canAmend: false,
      disabledReasonKey: "git.commitAmendDisabledOperation",
      isHeadPushed: false,
    };
  }
  const isHeadPushed = Boolean(
    summary.upstreamBranch && summary.aheadCount === 0,
  );
  return {
    canAmend: summary.conflictedCount === 0,
    disabledReasonKey: null,
    isHeadPushed,
  };
}

// Evaluates whether a local commit submission is currently permitted and returns the primary blocking reason if not.
export function evaluateCommitSubmitGuard(params: {
  status: GitStatusSnapshot | null;
  includeUnstaged: boolean;
  message: string;
  pending: boolean;
  amend?: boolean;
}): CommitSubmitGuard {
  if (params.pending) {
    return { canSubmit: false, blockReason: "pending" };
  }
  if (!params.status?.summary.available) {
    return { canSubmit: false, blockReason: "unavailable" };
  }
  if (params.status.summary.conflictedCount > 0) {
    return { canSubmit: false, blockReason: "conflicts_present" };
  }
  const op = params.status.summary.operationInProgress;
  const completableOp = isCompletableGitOperation(op);
  if (params.amend) {
    if (!params.status.summary.headOid) {
      return { canSubmit: false, blockReason: "no_head_commit" };
    }
    if (op !== null) {
      return { canSubmit: false, blockReason: "operation_in_progress" };
    }
  } else if (op !== null && !completableOp) {
    return { canSubmit: false, blockReason: "operation_in_progress" };
  }
  if (!hasGitIdentity(params.status.summary)) {
    return { canSubmit: false, blockReason: "missing_identity" };
  }
  const scope = computeCommitScopeSummary(
    params.status,
    params.includeUnstaged,
  );
  if (!params.amend && scope.fileCount === 0 && !completableOp) {
    return { canSubmit: false, blockReason: "no_changes" };
  }
  if (params.message.trim().length === 0) {
    return { canSubmit: false, blockReason: "empty_message" };
  }
  return { canSubmit: true, blockReason: null };
}
