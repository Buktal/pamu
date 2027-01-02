/**
 * Empty, error, unavailable, clean-tree, and empty-scope states for `WorkspaceChangesPane`.
 */

import type {
  GitBranchDiffUnavailableReason,
  GitUnavailableReason,
} from "@pamu/contracts";
import {
  AlertCircle,
  CheckCircle2,
  FlaskConicalOff,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  RefreshCw,
  Terminal,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { AppSpinner } from "@/components/Spinner";

// Renders the empty state when no active workspace is selected.
export function ChangesNoWorkspaceState() {
  const { t } = useTranslation();
  return (
    <EmptyState
      compact
      data-testid="workspace-changes-no-workspace"
      icon={<FolderOpen className="size-4" />}
      title={t("sidePane.noWorkspaceTitle")}
      description={t("sidePane.noWorkspaceDescription")}
    />
  );
}

// Renders the initial loading indicator while fetching Git status.
export function ChangesLoadingState() {
  const { t } = useTranslation();
  return (
    <div
      data-testid="workspace-changes-loading"
      className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
    >
      <AppSpinner className="size-4" />
      <span>{t("git.loadingStatus")}</span>
    </div>
  );
}

// Renders the recoverable error state when initial Git status lookup fails.
export function ChangesErrorState({
  error,
  onRetry,
}: {
  error: string;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <EmptyState
      compact
      data-testid="workspace-changes-error"
      icon={
        <AlertCircle className="size-4 text-destructive-surface-foreground" />
      }
      title={t("git.statusErrorTitle")}
      description={error}
      action={
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          <RefreshCw />
          <span>{t("files.retry")}</span>
        </Button>
      }
    />
  );
}

// Renders the structured unavailable state for plain directories, missing `git`, or missing folders.
export function ChangesUnavailableState({
  reason,
  workspaceName,
  onRefresh,
}: {
  reason: GitUnavailableReason | null;
  workspaceName: string;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const isGitUnavailable = reason === "git_unavailable";
  const isNotRepo = reason === "not_repository";
  return (
    <EmptyState
      compact
      data-testid={`workspace-changes-unavailable-${reason ?? "unknown"}`}
      icon={
        isGitUnavailable ? (
          <Terminal className="size-4" />
        ) : isNotRepo ? (
          <FolderGit2 className="size-4" />
        ) : (
          <FolderOpen className="size-4" />
        )
      }
      title={
        isGitUnavailable
          ? t("git.gitUnavailableTitle")
          : isNotRepo
            ? t("git.notRepositoryTitle")
            : t("git.workspaceUnavailableTitle")
      }
      description={
        isGitUnavailable
          ? t("git.gitUnavailableDescription")
          : isNotRepo
            ? t("git.notRepositoryDescription", { name: workspaceName })
            : t("git.workspaceUnavailableDescription")
      }
      action={
        <Button type="button" variant="outline" size="sm" onClick={onRefresh}>
          <RefreshCw />
          <span>{t("git.refresh")}</span>
        </Button>
      }
    />
  );
}

// Renders the clean working tree empty state naming the current branch in description.
export function ChangesCleanTreeState({
  currentBranch,
}: {
  currentBranch: string | null;
}) {
  const { t } = useTranslation();
  return (
    <EmptyState
      compact
      data-testid="workspace-changes-clean"
      icon={<CheckCircle2 className="size-4 text-success" />}
      title={t("git.cleanTreeTitle")}
      description={
        currentBranch
          ? t("git.cleanTreeDescriptionBranch", { branch: currentBranch })
          : t("git.cleanTreeDescription")
      }
    />
  );
}

// Renders the empty-scope prompt inviting the user to switch between staged and unstaged lists.
export function ChangesEmptyScopeState({
  activeSource,
  unstagedCount,
  stagedCount,
  onSwitchSource,
}: {
  activeSource: "unstaged" | "staged";
  unstagedCount: number;
  stagedCount: number;
  onSwitchSource: (next: "unstaged" | "staged") => void;
}) {
  const { t } = useTranslation();
  const isStagedSource = activeSource === "staged";
  return (
    <EmptyState
      compact
      data-testid={`workspace-changes-empty-${activeSource}`}
      title={isStagedSource ? t("git.noStagedTitle") : t("git.noUnstagedTitle")}
      description={
        isStagedSource
          ? t("git.noStagedDescription", { count: unstagedCount })
          : t("git.noUnstagedDescription", { count: stagedCount })
      }
      action={
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onSwitchSource(isStagedSource ? "unstaged" : "staged")}
        >
          {isStagedSource ? t("git.switchToUnstaged") : t("git.switchToStaged")}
        </Button>
      }
    />
  );
}

// Renders the empty state when every changed file in the active scope is hidden by the test-file filter.
export function ChangesAllTestsHiddenState({
  hiddenCount,
  onShowTestFiles,
}: {
  hiddenCount: number;
  onShowTestFiles: () => void;
}) {
  const { t } = useTranslation();
  return (
    <EmptyState
      compact
      data-testid="workspace-changes-all-tests-hidden"
      icon={<FlaskConicalOff className="size-4" />}
      title={t("git.allTestsHiddenTitle")}
      description={t("git.allTestsHiddenDescription", { count: hiddenCount })}
      action={
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="git-changes-show-tests-button"
          onClick={onShowTestFiles}
        >
          {t("git.showHiddenTestFilesAction")}
        </Button>
      }
    />
  );
}

// Renders the loading indicator while computing cumulative Branch vs Base file changes.
export function ChangesBranchDiffLoadingState() {
  const { t } = useTranslation();
  return (
    <div
      data-testid="workspace-branch-diff-loading"
      className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
    >
      <AppSpinner className="size-4" />
      <span>{t("git.branchDiffLoading")}</span>
    </div>
  );
}

// Renders the recoverable error state when loading Branch vs Base changes fails.
export function ChangesBranchDiffErrorState({
  error,
  onRetry,
}: {
  error: string;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <EmptyState
      compact
      data-testid="workspace-branch-diff-error"
      icon={
        <AlertCircle className="size-4 text-destructive-surface-foreground" />
      }
      title={t("git.branchDiffErrorTitle")}
      description={error}
      action={
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          <RefreshCw />
          <span>{t("files.retry")}</span>
        </Button>
      }
    />
  );
}

// Renders structured empty states when Branch vs Base cannot resolve a commit range (detached HEAD, no base, unborn, or orphan).
export function ChangesBranchDiffUnavailableState({
  reason,
}: {
  reason: GitBranchDiffUnavailableReason | null;
}) {
  const { t } = useTranslation();
  const titleKey =
    reason === "no_commits"
      ? "git.branchDiffNoCommitsTitle"
      : reason === "detached_head"
        ? "git.branchDiffDetachedTitle"
        : reason === "no_merge_base"
          ? "git.branchDiffNoMergeBaseTitle"
          : "git.branchDiffNoBaseTitle";
  const descriptionKey =
    reason === "no_commits"
      ? "git.branchDiffNoCommitsDescription"
      : reason === "detached_head"
        ? "git.branchDiffDetachedDescription"
        : reason === "no_merge_base"
          ? "git.branchDiffNoMergeBaseDescription"
          : "git.branchDiffNoBaseDescription";
  return (
    <EmptyState
      compact
      data-testid={`workspace-branch-diff-unavailable-${reason ?? "unknown"}`}
      icon={
        reason === "detached_head" ? (
          <GitBranch className="size-4" />
        ) : (
          <GitCompareArrows className="size-4" />
        )
      }
      title={t(titleKey)}
      description={t(descriptionKey)}
    />
  );
}

// Renders the clean empty state when HEAD has zero committed differences against its resolved base ref.
export function ChangesBranchDiffEmptyState({
  currentBranch,
  baseRef,
}: {
  currentBranch: string | null;
  baseRef: string | null;
}) {
  const { t } = useTranslation();
  return (
    <EmptyState
      compact
      data-testid="workspace-branch-diff-empty"
      icon={<CheckCircle2 className="size-4 text-success" />}
      title={t("git.branchDiffEmptyTitle")}
      description={
        currentBranch && baseRef
          ? t("git.branchDiffEmptyDescription", {
              branch: currentBranch,
              base: baseRef,
            })
          : t("git.branchDiffEmptyDescriptionFallback")
      }
    />
  );
}
