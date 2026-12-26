/**
 * Empty, error, unavailable, clean-tree, and empty-scope states for `WorkspaceChangesPane`.
 */

import type { GitDiffScope, GitUnavailableReason } from "@pamu/contracts";
import {
  AlertCircle,
  CheckCircle2,
  FolderGit2,
  FolderOpen,
  GitBranch,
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

// Renders the clean working tree empty state with optional current branch pill.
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
      action={
        currentBranch ? (
          <div className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-2 py-1 font-mono text-xs text-muted-foreground">
            <GitBranch className="size-3 shrink-0" />
            <span>{currentBranch}</span>
          </div>
        ) : undefined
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
  activeSource: GitDiffScope;
  unstagedCount: number;
  stagedCount: number;
  onSwitchSource: (next: GitDiffScope) => void;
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
