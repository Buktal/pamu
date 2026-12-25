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
      <div className="flex w-full max-w-xl min-w-0 flex-col items-center gap-4">
        <div className="flex flex-col items-center gap-1.5 text-center">
          <h2 className="text-xl font-semibold text-foreground">
            {t("thread.bindingHeading")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t("thread.bindingSubtitle")}
          </p>
        </div>

        <div
          data-testid="empty-thread-binding-pill"
          className="flex max-w-full min-w-0 items-center gap-2 rounded-full border border-border-subtle bg-surface px-3.5 py-1.5 text-sm"
        >
          <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span
            title={executionPath}
            className="min-w-0 max-w-full truncate text-foreground"
          >
            {truncatePathMiddle(executionPath, 44)}
          </span>
          <span aria-hidden="true" className="text-border">
            ·
          </span>
          <span className="shrink-0 font-medium text-muted-foreground">
            {providerLabel}
          </span>
        </div>
      </div>
    </div>
  );
}
