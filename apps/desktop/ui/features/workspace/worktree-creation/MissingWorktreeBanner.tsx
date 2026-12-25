/**
 * Read-only warning banner rendered in `ThreadView` when a thread's bound managed Worktree
 * directory has been removed or deleted externally, offering explicit rebuild-from-branch recovery
 * when the thread's recorded local branch is available.
 */

import type { Thread } from "@pamu/contracts";
import { AlertCircle, AlertTriangle, RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { resolveThreadExecutionPath } from "@/lib/executionRoot";
import { canRebuildMissingWorktree } from "./worktreeCreationModel";

export interface MissingWorktreeBannerProps {
  thread: Thread;
  rebuilding: boolean;
  rebuildError: string | null;
  onRebuild: () => void;
}

// Displays the missing-Worktree read-only warning banner with optional Rebuild-from-branch action and error feedback.
export function MissingWorktreeBanner({
  thread,
  rebuilding,
  rebuildError,
  onRebuild,
}: MissingWorktreeBannerProps) {
  const { t } = useTranslation();
  const canRebuild = canRebuildMissingWorktree(thread);
  const missingPath = resolveThreadExecutionPath(thread);
  const branch = thread.worktreeBranch?.trim() || null;

  return (
    <div data-testid="missing-worktree-banner" className="shrink-0 px-6 pt-4">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-2">
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          title={t("worktreeFlow.missingBannerTitle")}
          description={
            branch
              ? t("worktreeFlow.missingBannerDescriptionWithBranch", {
                  path: missingPath,
                  branch,
                })
              : t("worktreeFlow.missingBannerDescriptionNoBranch", {
                  path: missingPath,
                })
          }
          className="rounded-xl px-4 py-3"
          action={
            canRebuild ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="rebuild-worktree-button"
                disabled={rebuilding}
                onClick={onRebuild}
                className="gap-1.5"
              >
                {rebuilding ? <AppSpinner /> : <RotateCcw />}
                <span>
                  {rebuilding
                    ? t("worktreeFlow.rebuildingAction")
                    : t("worktreeFlow.rebuildAction")}
                </span>
              </Button>
            ) : undefined
          }
        />

        {rebuildError && (
          <div data-testid="rebuild-worktree-error">
            <StatusAlert
              tone="destructive"
              icon={<AlertCircle />}
              title={t("worktreeFlow.rebuildFailedTitle")}
              description={rebuildError}
              className="rounded-xl px-4 py-2.5"
            />
          </div>
        )}
      </div>
    </div>
  );
}
