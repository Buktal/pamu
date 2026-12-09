/**
 * Pure domain utilities for controlled Git remote push review, default-branch safety gates,
 * structured `GitPushFailureKind` classification and copy mapping, Commit & Push eligibility,
 * and the decoupled PR-dialog open event dispatched for cross-feature continuation.
 */
import type {
  CommandFailureCode,
  GitPushFailureKind,
  GitPushPreview,
  GitStatusSnapshot,
  GitStatusSummary,
  PullRequestSnapshot,
} from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";
import {
  countUniqueChangedFiles,
  isGitWorkflowAvailable,
} from "./gitWorkflowModel";

/** Custom window event dispatched to open or focus the Pull Request dialog without circular feature imports. */
export const OPEN_PULL_REQUEST_DIALOG_EVENT = "pamu:open-pull-request-dialog";

/** Optional execution-root and branch metadata attached to `OPEN_PULL_REQUEST_DIALOG_EVENT`. */
export interface OpenPullRequestDialogDetail {
  workspaceId?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
  preferStatusPopover?: boolean;
}

/** Structured push failure payload retained in workflow state for inline recovery and retry. */
export interface GitPushFailureState {
  kind: GitPushFailureKind;
  message: string | null;
  outputExcerpt: string | null;
  outputTruncated: boolean;
  errorId: string | null;
}

/** Preserved partial-success context when a local commit succeeded but immediate push failed. */
export interface CommitPushPartialState {
  commitOid: string;
  shortOid: string;
  branchName: string | null;
  failure: GitPushFailureState;
}

export type PushSubmitBlockReason =
  | "pushing"
  | "loading"
  | "write_lease_busy"
  | "unavailable"
  | "default_branch_unconfirmed"
  | "up_to_date";

export interface PushSubmitGuard {
  canSubmit: boolean;
  blockReason: PushSubmitBlockReason | null;
}

export interface PushFailureCopyKeys {
  titleKey: TranslationKey;
  guidanceKey: TranslationKey;
}

// Dispatches the decoupled window event requesting the Pull Request dialog to open for the active branch.
export function dispatchOpenPullRequestDialog(
  detail: OpenPullRequestDialogDetail = {},
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<OpenPullRequestDialogDetail>(
      OPEN_PULL_REQUEST_DIALOG_EVENT,
      { detail },
    ),
  );
}

// Checks whether a pull request snapshot is currently open or in draft state.
export function isOpenPullRequest(
  pr: PullRequestSnapshot | null | undefined,
): pr is PullRequestSnapshot {
  return Boolean(pr && (pr.state === "open" || pr.state === "draft"));
}

// Returns whether `upstreamBranch` tracks `currentBranch`'s own remote branch rather than an unrelated base alias (e.g. `origin/main`).
export function hasMatchingBranchUpstream(
  currentBranch: string | null | undefined,
  upstreamBranch: string | null | undefined,
  remotes?: readonly string[],
): boolean {
  const current = currentBranch?.trim() ?? "";
  const upstream = upstreamBranch?.trim() ?? "";
  if (!current || !upstream) return false;

  let remoteBranch: string | null = null;
  if (remotes && remotes.length > 0) {
    let matchedRemote: string | null = null;
    for (const remote of remotes) {
      if (
        upstream.startsWith(`${remote}/`) &&
        (matchedRemote === null || remote.length > matchedRemote.length)
      ) {
        matchedRemote = remote;
      }
    }
    if (matchedRemote !== null) {
      remoteBranch = upstream.slice(matchedRemote.length + 1);
    }
  }

  if (remoteBranch === null) {
    const slashIndex = upstream.indexOf("/");
    if (slashIndex <= 0) return false;
    remoteBranch = upstream.slice(slashIndex + 1);
  }
  if (!remoteBranch) return false;

  return (
    remoteBranch === current ||
    (current.endsWith(`/${remoteBranch}`) && upstream.endsWith(`/${current}`))
  );
}

// Determines whether the composer-dock Git changes/delivery pill should be visible.
export function shouldShowComposerGitPill(
  status: GitStatusSnapshot | null,
  activeBranchPullRequest: PullRequestSnapshot | null = null,
): boolean {
  if (!isGitWorkflowAvailable(status) || !status) return false;
  if (countUniqueChangedFiles(status) > 0) return true;
  if (status.summary.aheadCount > 0) return true;
  return isOpenPullRequest(activeBranchPullRequest);
}

// Checks whether the active repository summary supports immediate "Commit & Push" (attached branch + remote).
export function canCommitAndPush(summary: GitStatusSummary | null): boolean {
  if (!summary?.available) return false;
  if (summary.detachedHead) return false;
  if (!summary.currentBranch?.trim()) return false;
  return summary.remotes.length > 0;
}

// Evaluates whether submitting `pushGitBranch` is currently allowed from the active push preview state.
export function evaluatePushSubmitGuard(params: {
  preview: GitPushPreview | null;
  confirmDefaultBranch: boolean;
  writeLeaseBusy: boolean;
  pushing: boolean;
  previewLoading: boolean;
}): PushSubmitGuard {
  if (params.pushing) {
    return { canSubmit: false, blockReason: "pushing" };
  }
  if (params.previewLoading) {
    return { canSubmit: false, blockReason: "loading" };
  }
  if (params.writeLeaseBusy) {
    return { canSubmit: false, blockReason: "write_lease_busy" };
  }
  if (
    !params.preview?.available ||
    !params.preview.localBranch ||
    !params.preview.remoteName
  ) {
    return { canSubmit: false, blockReason: "unavailable" };
  }
  if (params.preview.isDefaultBranch && !params.confirmDefaultBranch) {
    return { canSubmit: false, blockReason: "default_branch_unconfirmed" };
  }
  if (!params.preview.setUpstream && params.preview.aheadCount === 0) {
    return { canSubmit: false, blockReason: "up_to_date" };
  }
  return { canSubmit: true, blockReason: null };
}

// Maps structured backend `CommandFailureCode` values into stable `GitPushFailureKind` classifications.
export function mapCommandFailureCodeToPushFailureKind(
  code: CommandFailureCode | null,
): GitPushFailureKind {
  switch (code) {
    case "git_push_no_remote":
      return "no_remote";
    case "git_push_detached_head":
      return "detached_head";
    case "git_push_auth_failed":
      return "auth_failed";
    case "git_push_permission_denied":
      return "permission_denied";
    case "git_push_non_fast_forward":
      return "non_fast_forward";
    case "git_push_remote_rejected":
      return "remote_rejected";
    case "git_push_timeout":
      return "timeout";
    case "git_push_cancelled":
      return "cancelled";
    default:
      return "unknown";
  }
}

// Maps each `GitPushFailureKind` to localized title and actionable recovery guidance i18n keys.
export function resolvePushFailureCopyKeys(
  kind: GitPushFailureKind,
): PushFailureCopyKeys {
  switch (kind) {
    case "non_fast_forward":
      return {
        titleKey: "git.pushFailureNonFastForwardTitle",
        guidanceKey: "git.pushFailureNonFastForwardGuidance",
      };
    case "auth_failed":
      return {
        titleKey: "git.pushFailureAuthFailedTitle",
        guidanceKey: "git.pushFailureAuthFailedGuidance",
      };
    case "permission_denied":
      return {
        titleKey: "git.pushFailurePermissionDeniedTitle",
        guidanceKey: "git.pushFailurePermissionDeniedGuidance",
      };
    case "host_key_unverified":
      return {
        titleKey: "git.pushFailureHostKeyTitle",
        guidanceKey: "git.pushFailureHostKeyGuidance",
      };
    case "remote_unreachable":
      return {
        titleKey: "git.pushFailureUnreachableTitle",
        guidanceKey: "git.pushFailureUnreachableGuidance",
      };
    case "remote_rejected":
      return {
        titleKey: "git.pushFailureRemoteRejectedTitle",
        guidanceKey: "git.pushFailureRemoteRejectedGuidance",
      };
    case "hook_failed":
      return {
        titleKey: "git.pushFailureHookFailedTitle",
        guidanceKey: "git.pushFailureHookFailedGuidance",
      };
    case "no_remote":
      return {
        titleKey: "git.pushFailureNoRemoteTitle",
        guidanceKey: "git.pushFailureNoRemoteGuidance",
      };
    case "detached_head":
      return {
        titleKey: "git.pushFailureDetachedHeadTitle",
        guidanceKey: "git.pushFailureDetachedHeadGuidance",
      };
    case "cancelled":
      return {
        titleKey: "git.pushFailureCancelledTitle",
        guidanceKey: "git.pushFailureCancelledGuidance",
      };
    case "timeout":
      return {
        titleKey: "git.pushFailureTimeoutTitle",
        guidanceKey: "git.pushFailureTimeoutGuidance",
      };
    case "branch_changed":
      return {
        titleKey: "git.pushFailureBranchChangedTitle",
        guidanceKey: "git.pushFailureBranchChangedGuidance",
      };
    default:
      return {
        titleKey: "git.pushFailureUnknownTitle",
        guidanceKey: "git.pushFailureUnknownGuidance",
      };
  }
}

// Formats sanitized error details (output excerpt, fallback message, and optional Pamu Error ID) for display and copy.
export function formatPushFailureDetails(
  failure: GitPushFailureState | null,
): string | null {
  if (!failure) return null;
  const parts: string[] = [];
  if (failure.message?.trim()) {
    parts.push(failure.message.trim());
  }
  if (
    failure.outputExcerpt?.trim() &&
    failure.outputExcerpt.trim() !== failure.message?.trim()
  ) {
    parts.push(failure.outputExcerpt.trim());
  }
  if (failure.errorId?.trim()) {
    parts.push(`Pamu Error ID: ${failure.errorId.trim()}`);
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}
