/**
 * Read-only subagent directory pane rendered in a closable right side-pane tab.
 * Groups all active and finished subagents for the current thread and opens detail tabs on click.
 */

import { cn } from "cn";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useThreadStructuralProjection } from "@/agent/projection";
import { Pressable } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import {
  isSubagentActiveStatus,
  resolveSubagentTabTitle,
  SUBAGENT_STATUS_LABEL_KEYS,
  SubagentStatusAvatar,
} from "@/features/threads/turn/SubagentSummaryRow";
import {
  collectThreadSubagents,
  type SubagentCapsuleEntry,
} from "@/features/threads/turn/SubagentsStatusCapsule";
import { projectAssistantCodeComments } from "@/lib/code-comments";
import { formatRelativeTime } from "@/lib/format";
import { useLayoutStore } from "@/state";

// Extracts one clean preview line from the latest assistant text trace entry or summary.
function resolveDirectoryPreview(entry: SubagentCapsuleEntry): string | null {
  const { item } = entry;
  for (let i = item.traceItems.length - 1; i >= 0; i -= 1) {
    const trace = item.traceItems[i];
    if (trace?.kind === "assistant_text" && trace.text?.trim()) {
      const visible = projectAssistantCodeComments(trace.text, {
        streaming: false,
      }).visibleText;
      const line = visible
        .split(/\r?\n/)
        .map((part) => part.trim())
        .find((part) => part.length > 0);
      if (line) return line;
    }
  }
  const fallback = item.error ?? item.summary;
  return fallback && fallback.trim() !== (item.taskTitle ?? "").trim()
    ? fallback.trim()
    : null;
}

// Renders one clickable subagent directory row with status avatar, title, 1-line summary, and timestamp.
function DirectoryRow({
  entry,
  onOpen,
}: {
  entry: SubagentCapsuleEntry;
  onOpen: (entry: SubagentCapsuleEntry) => void;
}) {
  const { t, i18n } = useTranslation();
  const { item } = entry;
  const isActive = isSubagentActiveStatus(item.status);
  const preview = resolveDirectoryPreview(entry);
  const timestamp = item.endedAt ?? item.startedAt;
  const relativeTime = formatRelativeTime(timestamp, i18n.language);
  const title = item.taskTitle?.trim() || item.name;

  return (
    <Pressable
      type="button"
      data-testid={`subagent-directory-row-${item.nativeSubagentId}`}
      onClick={() => onOpen(entry)}
      className="flex w-full min-w-0 cursor-pointer items-start gap-3 rounded-lg px-3 py-2 text-left text-base transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <span className="flex h-[1lh] w-5 shrink-0 items-center justify-center">
        <SubagentStatusAvatar
          name={item.role || item.name}
          status={item.status}
          showResultBadge={
            item.status === "completed" || item.status === "failed"
          }
          motionPaused={!isActive}
          badgeStrokeColor="var(--background)"
          className="size-5"
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-foreground">{title}</span>
          {item.status !== "completed" && (
            <span
              className={cn(
                "shrink-0 text-sm",
                item.status === "failed"
                  ? "text-destructive-surface-foreground"
                  : "text-subtle-foreground",
              )}
            >
              {t(SUBAGENT_STATUS_LABEL_KEYS[item.status])}
            </span>
          )}
        </span>
        {preview && (
          <span className="mt-0.5 block truncate text-sm text-muted-foreground">
            {preview}
          </span>
        )}
      </span>
      <span className="shrink-0 text-sm tabular-nums text-subtle-foreground">
        {relativeTime}
      </span>
    </Pressable>
  );
}

// Displays active and settled subagents for one thread inside the workspace side pane.
export function SubagentDirectoryPane({ threadId }: { threadId: string }) {
  const { t } = useTranslation();
  const projection = useThreadStructuralProjection(threadId);
  const turns = projection?.snapshot?.turns;
  const entries = useMemo(
    () => (turns ? collectThreadSubagents(turns) : []),
    [turns],
  );
  const activeEntries = useMemo(
    () => entries.filter((entry) => isSubagentActiveStatus(entry.item.status)),
    [entries],
  );
  const settledEntries = useMemo(
    () => entries.filter((entry) => !isSubagentActiveStatus(entry.item.status)),
    [entries],
  );

  const handleOpen = (entry: SubagentCapsuleEntry) => {
    useLayoutStore.getState().openSubagentTab({
      threadId,
      turnId: entry.turnId,
      itemId: entry.item.id,
      subagentId: entry.item.subagentId,
      nativeSubagentId: entry.item.nativeSubagentId,
      title: resolveSubagentTabTitle(entry.item),
      role: entry.item.role,
    });
  };

  if (entries.length === 0) {
    return (
      <EmptyState
        compact
        data-testid="subagent-directory-empty"
        title={t("subagents.directoryEmptyTitle")}
        description={t("subagents.directoryEmptyDescription")}
        className="min-h-0 flex-1"
      />
    );
  }

  return (
    <div
      data-testid="subagent-directory-pane"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-background px-2 py-3"
    >
      {activeEntries.length > 0 && (
        <section>
          <h3 className="px-3 pb-1.5 text-sm font-medium text-subtle-foreground">
            {t("subagents.directoryRunningSection", {
              count: activeEntries.length,
            })}
          </h3>
          {activeEntries.map((entry) => (
            <DirectoryRow
              key={entry.item.id}
              entry={entry}
              onOpen={handleOpen}
            />
          ))}
        </section>
      )}

      {settledEntries.length > 0 && (
        <section className={activeEntries.length > 0 ? "mt-3" : undefined}>
          <h3 className="px-3 pb-1.5 text-sm font-medium text-subtle-foreground">
            {t("subagents.directorySettledSection", {
              count: settledEntries.length,
            })}
          </h3>
          {settledEntries.map((entry) => (
            <DirectoryRow
              key={entry.item.id}
              entry={entry}
              onOpen={handleOpen}
            />
          ))}
        </section>
      )}
    </div>
  );
}
