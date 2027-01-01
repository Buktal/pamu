/**
 * Unified adaptive workspace and Git branch pill mounted in the active thread `TitleBar`.
 * Joins workspace/worktree inspection with local branch switching inside a single container
 * that truncates labels smoothly below 620px and condenses to icon triggers below 480px.
 */

import { cn } from "cn";
import type { ReactNode } from "react";
import {
  isGitWorkflowAvailable,
  useWorkspaceGitStore,
} from "@/features/workspace/git";
import { TitleBarWorkspaceBadge } from "@/features/workspace/worktree-creation";

export interface TitleBarContextPillProps {
  workspaceId: string | null;
  workspaceName: string;
  executionPath: string;
  worktreePath: string | null;
  gitBranch: string | null;
  gitBranchSlot?: ReactNode;
  available: boolean;
  isGitRepo: boolean;
  hostActionsAvailable: boolean;
  onOpenManageWorktrees?: (workspaceId: string) => void;
}

// Renders one adaptive pill combining workspace/worktree details and live Git branch switching.
export function TitleBarContextPill({
  workspaceId,
  workspaceName,
  executionPath,
  worktreePath,
  gitBranch,
  gitBranchSlot,
  available,
  isGitRepo,
  hostActionsAvailable,
  onOpenManageWorktrees,
}: TitleBarContextPillProps) {
  const gitStatus = useWorkspaceGitStore((state) => state.status);
  const showInteractiveBranch =
    Boolean(gitBranchSlot) && isGitWorkflowAvailable(gitStatus);

  return (
    <div
      data-testid="titlebar-context-pill"
      className={cn(
        "inline-flex h-7 min-w-0 shrink items-center overflow-hidden rounded-md border border-border-subtle bg-surface transition-colors hover:border-border-hover",
        !available && "border-warning/30 bg-warning-surface",
      )}
    >
      <TitleBarWorkspaceBadge
        workspaceId={workspaceId}
        workspaceName={workspaceName}
        executionPath={executionPath}
        worktreePath={worktreePath}
        gitBranch={gitBranch}
        showFallbackBranch={!showInteractiveBranch}
        embedded
        available={available}
        isGitRepo={isGitRepo}
        hostActionsAvailable={hostActionsAvailable}
        onOpenManageWorktrees={onOpenManageWorktrees}
      />

      {showInteractiveBranch && (
        <>
          <span
            aria-hidden="true"
            data-testid="titlebar-context-pill-divider"
            className="text-xs text-subtle-foreground select-none @max-[480px]/titlebar:hidden"
          >
            /
          </span>
          <span
            aria-hidden="true"
            className="hidden h-3.5 w-px shrink-0 bg-border-subtle @max-[480px]/titlebar:inline-block"
          />
          {gitBranchSlot}
        </>
      )}
    </div>
  );
}
