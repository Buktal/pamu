/**
 * Displays persisted workspace, provider, CLI path, and native session bindings when a thread has no turns yet.
 */

import type { Thread } from "@pamu/contracts";
import { FolderGit2, FolderOpen, Link2, Terminal } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  normalizeWorktreePath,
  resolveThreadExecutionPath,
} from "@/lib/executionRoot";
import { cn } from "@/lib/utils";

interface EmptyThreadOverviewProps {
  thread: Thread;
  providerLabel: string;
}

// Renders the calm binding summary card shown inside newly created threads before the first turn.
export function EmptyThreadOverview({
  thread,
  providerLabel,
}: EmptyThreadOverviewProps) {
  const { t } = useTranslation();
  const hasWorktree = normalizeWorktreePath(thread.worktreePath) !== null;
  const executionPath = resolveThreadExecutionPath(thread);
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8">
      <div className="flex w-full max-w-2xl flex-col gap-4 rounded-2xl border border-border bg-panel p-5">
        <div className="flex flex-col gap-1">
          <h2 className="text-ui-lg font-semibold text-foreground">
            {t("thread.bindingHeading")}
          </h2>
          <p className="text-ui-sm text-muted-foreground">
            {t("thread.bindingSubtitle")}
          </p>
        </div>

        <div className="grid gap-3 rounded-xl border border-border-subtle bg-card p-4 text-ui-sm">
          <BindingRow
            icon={
              hasWorktree ? (
                <FolderGit2 className="size-3.5 text-muted-foreground" />
              ) : (
                <FolderOpen className="size-3.5 text-muted-foreground" />
              )
            }
            label={
              hasWorktree
                ? t("worktreeFlow.popoverPathLabel")
                : t("thread.workspaceLabel")
            }
            value={executionPath}
            mono
          />
          <BindingRow
            icon={<Terminal className="size-3.5 text-muted-foreground" />}
            label={t("thread.providerLabel")}
            value={providerLabel}
          />
          <BindingRow
            icon={<Terminal className="size-3.5 text-muted-foreground" />}
            label={t("thread.executableLabel")}
            value={thread.provider.executablePath ?? t("thread.executableAuto")}
            mono={thread.provider.executablePath !== null}
          />
          <BindingRow
            icon={<Link2 className="size-3.5 text-muted-foreground" />}
            label={t("thread.nativeSessionLabel")}
            value={thread.nativeSession ?? t("thread.nativeSessionPending")}
            mono={thread.nativeSession !== null}
          />
        </div>
      </div>
    </div>
  );
}

interface BindingRowProps {
  icon: ReactNode;
  label: string;
  value: string;
  mono?: boolean;
}

// Displays a single key-value row in the empty thread binding summary card.
function BindingRow({ icon, label, value, mono }: BindingRowProps) {
  return (
    <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <span className="inline-flex shrink-0 items-center gap-1.5 text-ui-sm text-muted-foreground">
        {icon}
        <span>{label}</span>
      </span>
      <span
        title={value}
        className={cn(
          "truncate text-ui-sm text-card-foreground",
          mono ? "font-mono" : "font-medium",
        )}
      >
        {value}
      </span>
    </div>
  );
}
