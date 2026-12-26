/**
 * Renders one collapsible workspace group inside Settings -> Archive Management.
 * Lazy-mounts inner `SettingsCard` rows only when expanded, displays clean 2-line clickable rows
 * (title + `timestamp · provider` text) without decorative pills, and keeps strictly 2 row actions.
 */
import type { ArchivedThreadSort, Thread } from "@pamu/contracts";
import { cn } from "cn";
import {
  ChevronRight,
  Folder,
  MoreHorizontal,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  Collapsible,
  CollapsibleTrigger,
  SmoothCollapsibleContent,
} from "@/components/motion";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { SettingsCard } from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import {
  type ArchiveWorkspaceGroup,
  formatArchiveTimestamp,
} from "./archiveUtils";

/** Number of archived rows rendered per workspace group before showing "Show more". */
const ARCHIVE_GROUP_PAGE_SIZE = 50;

export interface ArchiveGroupActions {
  onOpenThread: (thread: Thread) => void;
  onRestoreThread: (thread: Thread) => Promise<void>;
  onRestoreGroup: (threads: Thread[]) => Promise<void>;
  onRequestDeleteThread: (thread: Thread) => void;
  onRequestDeleteGroup: (group: ArchiveWorkspaceGroup) => void;
}

export interface ArchiveGroupCardProps {
  group: ArchiveWorkspaceGroup;
  sort: ArchivedThreadSort;
  locale: string;
  busy: boolean;
  pendingThreadIds: ReadonlySet<string>;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  actions: ArchiveGroupActions;
}

// Renders one clean 2-line archived chat row with strictly delete and restore actions.
function ArchiveThreadRow({
  thread,
  sort,
  locale,
  rowPending,
  rowDisabled,
  actions,
}: {
  thread: Thread;
  sort: ArchivedThreadSort;
  locale: string;
  rowPending: boolean;
  rowDisabled: boolean;
  actions: ArchiveGroupActions;
}) {
  const { t } = useTranslation();
  const providerLabel = providerDisplayLabel(thread.provider.provider);
  const displayTitle =
    thread.title ??
    t("sidebar.newThreadFallbackTitle", {
      provider: providerLabel,
    });
  const timestamp = sort === "createdAt" ? thread.createdAt : thread.updatedAt;

  return (
    <div
      data-testid="archive-thread-row"
      data-thread-id={thread.id}
      className="flex min-w-0 items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-hover"
    >
      <Pressable
        type="button"
        onClick={() => actions.onOpenThread(thread)}
        className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          className="truncate text-base font-medium text-foreground"
          title={displayTitle}
        >
          {displayTitle}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-sm text-subtle-foreground">
          <time
            dateTime={timestamp > 0 ? new Date(timestamp).toISOString() : ""}
            className="shrink-0 tabular-nums"
          >
            {formatArchiveTimestamp(timestamp, locale)}
          </time>
          <span aria-hidden="true">·</span>
          <span className="truncate">{providerLabel}</span>
        </span>
      </Pressable>

      <div className="flex shrink-0 items-center gap-2">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                data-testid="archive-row-delete"
                size="icon-sm"
                variant="ghost"
                disabled={rowDisabled}
                aria-label={t("archive.deleteSingleAria", {
                  title: displayTitle,
                })}
                onClick={() => actions.onRequestDeleteThread(thread)}
                className="text-muted-foreground hover:text-destructive-surface-foreground"
              />
            }
          >
            <Trash2 className="size-4" />
          </TooltipTrigger>
          <AppTooltipContent>
            {t("archive.deleteSingleAria", { title: displayTitle })}
          </AppTooltipContent>
        </Tooltip>
        <Button
          type="button"
          data-testid="archive-row-restore"
          size="sm"
          variant="outline"
          disabled={rowDisabled}
          onClick={() => void actions.onRestoreThread(thread)}
        >
          {rowPending ? (
            <AppSpinner className="size-3.5" />
          ) : (
            t("archive.restoreAction")
          )}
        </Button>
      </div>
    </div>
  );
}

// Collapsible workspace archive section lazy-mounting clean 2-line rows when expanded.
export function ArchiveGroupCard({
  group,
  sort,
  locale,
  busy,
  pendingThreadIds,
  expanded,
  onExpandedChange,
  actions,
}: ArchiveGroupCardProps) {
  const { t } = useTranslation();
  const [limit, setLimit] = useState(ARCHIVE_GROUP_PAGE_SIZE);
  const groupMenuDisabled = busy || pendingThreadIds.size > 0;

  const groupLabel = group.workspaceAvailable
    ? group.workspaceName
    : `${group.workspaceName} · ${t("archive.workspaceUnavailableSuffix")}`;

  return (
    <section
      data-testid="archive-group"
      data-workspace-id={group.workspaceId ?? ""}
      className="min-w-0"
    >
      <Collapsible open={expanded} onOpenChange={onExpandedChange}>
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="min-w-0 flex-1">
            <CollapsibleTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="lg"
                  data-testid="archive-group-toggle"
                  className="w-full min-w-0 justify-start gap-2 px-1 text-left font-medium text-foreground"
                />
              }
            >
              <Folder
                aria-hidden="true"
                className="shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 truncate" title={group.workspacePath}>
                {groupLabel}
              </span>
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  "size-3.5 shrink-0 text-subtle-foreground transition-transform",
                  expanded && "rotate-90",
                )}
              />
            </CollapsibleTrigger>
          </h3>

          <span className="shrink-0 text-sm tabular-nums text-subtle-foreground">
            {t("archive.groupCount", { count: group.threads.length })}
          </span>

          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  data-testid="archive-group-menu"
                  size="icon-sm"
                  variant="ghost"
                  disabled={groupMenuDisabled}
                  aria-label={t("archive.groupActions", {
                    name: group.workspaceName,
                  })}
                  className="text-muted-foreground"
                />
              }
            >
              <MoreHorizontal className="size-4" />
            </DropdownMenuTrigger>
            <AppDropdownMenuContent align="end" side="bottom" sideOffset={4}>
              <DropdownMenuGroup>
                <AppDropdownMenuItem
                  data-testid="archive-group-restore"
                  disabled={groupMenuDisabled}
                  onClick={() => void actions.onRestoreGroup(group.threads)}
                  className="gap-2 px-2 py-1.5"
                >
                  <RotateCcw className="size-3.5" />
                  <span>{t("archive.restoreAllInGroup")}</span>
                </AppDropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <AppDropdownMenuItem
                  data-testid="archive-group-delete"
                  variant="destructive"
                  disabled={groupMenuDisabled}
                  onClick={() => actions.onRequestDeleteGroup(group)}
                  className="gap-2 px-2 py-1.5"
                >
                  <Trash2 className="size-3.5" />
                  <span>{t("archive.deleteAllInGroup")}</span>
                </AppDropdownMenuItem>
              </DropdownMenuGroup>
            </AppDropdownMenuContent>
          </DropdownMenu>
        </div>

        <SmoothCollapsibleContent className="pt-2">
          {expanded ? (
            <SettingsCard className="divide-border/50">
              {group.threads.slice(0, limit).map((thread) => {
                const rowPending = pendingThreadIds.has(thread.id);
                return (
                  <ArchiveThreadRow
                    key={thread.id}
                    thread={thread}
                    sort={sort}
                    locale={locale}
                    rowPending={rowPending}
                    rowDisabled={busy || rowPending}
                    actions={actions}
                  />
                );
              })}

              {group.threads.length > limit && (
                <div className="px-4 py-2">
                  <Button
                    type="button"
                    data-testid="archive-show-more"
                    variant="ghost"
                    size="sm"
                    onClick={() => setLimit((n) => n + ARCHIVE_GROUP_PAGE_SIZE)}
                    className="w-full text-muted-foreground hover:text-foreground"
                  >
                    {t("archive.showMore", {
                      count: group.threads.length - limit,
                    })}
                  </Button>
                </div>
              )}
            </SettingsCard>
          ) : null}
        </SmoothCollapsibleContent>
      </Collapsible>
    </section>
  );
}
