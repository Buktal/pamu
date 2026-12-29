/**
 * Calm welcome state shown when a thread has no turns yet: a short heading plus one pill naming the
 * execution root and the bound provider.
 */

import type { Thread } from "@pamu/contracts";
import { FolderGit2, FolderOpen } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  normalizeWorktreePath,
  resolveThreadExecutionPath,
  truncatePathMiddle,
} from "@/lib/executionRoot";

interface EmptyThreadOverviewProps {
  thread: Thread;
  providerLabel: string;
}

// Renders a centered welcome with the execution root and provider for a newly created thread.
export function EmptyThreadOverview({
  thread,
  providerLabel,
}: EmptyThreadOverviewProps) {
  const { t } = useTranslation();
  const hasWorktree = normalizeWorktreePath(thread.worktreePath) !== null;
  const executionPath = resolveThreadExecutionPath(thread);
  const FolderIcon = hasWorktree ? FolderGit2 : FolderOpen;

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8 [scrollbar-gutter:stable]">
      <div className="flex w-full max-w-xl min-w-0 flex-col items-center gap-2.5">
        <h2 className="text-xl font-semibold text-foreground">
          {t("thread.bindingHeading")}
        </h2>

        <div
          data-testid="empty-thread-binding-pill"
          className="flex max-w-full min-w-0 items-center gap-2 text-sm text-muted-foreground"
        >
          <FolderIcon className="size-3.5 shrink-0" />
          <span title={executionPath} className="min-w-0 max-w-full truncate">
            {truncatePathMiddle(executionPath, 44)}
          </span>
          <span aria-hidden="true" className="text-border">
            ·
          </span>
          <span className="shrink-0 font-medium text-foreground">
            {providerLabel}
          </span>
        </div>
      </div>
    </div>
  );
}
