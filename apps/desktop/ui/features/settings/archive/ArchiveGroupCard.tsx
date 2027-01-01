/**
 * Renders one collapsible workspace group inside Settings -> Archive Management's unified card.
 * Uses an integrated full-width header bar, lazy-mounts clean 2-line clickable rows only when
 * expanded, reserves a warning badge strictly for unavailable workspace paths, and keeps 2 row actions.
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
import { AppSpinner } from "@/components/Spinner";
import { StatusBadge } from "@/components/StatusBadge";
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
  onRestoreGroup: (group: ArchiveWorkspaceGroup) => Promise<void>;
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
  canLoadMore?: boolean;
  isFetchingMore?: boolean;
  onLoadMore?: () => void;
  actions: ArchiveGroupActions;
}

// Renders one clean 2-line archived chat row aligned under the workspace folder rail.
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
      className="group/row flex min-w-0 items-center justify-between gap-3 py-2.5 pr-4 pl-9.5 transition-colors hover:bg-hover"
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

      <div className="flex shrink-0 items-center gap-1.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                data-testid="archive-row-delete"
                size="icon-md"
                variant="ghost"
                disabled={rowDisabled}
                aria-label={t("archive.deleteSingleAria", {
                  title: displayTitle,
                })}
                onClick={() => actions.onRequestDeleteThread(thread)}
                className="text-subtle-foreground hover:bg-destructive-surface hover:text-destructive-surface-foreground"
              />
            }
          >
            <Trash2 className="size-3.5" />
          </TooltipTrigger>
          <AppTooltipContent>
            {t("archive.deleteSingleTooltip")}
          </AppTooltipContent>
        </Tooltip>
        <Button
          type="button"
          data-testid="archive-row-restore"
          size="default"
          variant="outline"
          disabled={rowDisabled}
          aria-busy={rowPending}
          onClick={() => void actions.onRestoreThread(thread)}
        >
          {rowPending ? (
            <AppSpinner data-icon="inline-start" className="size-3.5" />
          ) : (
            <RotateCcw data-icon="inline-start" className="size-3.5" />
          )}
          {t("archive.restoreAction")}
        </Button>
      </div>
    </div>
  );
}

// Collapsible workspace archive section with an integrated header bar and lazy-mounted rows.
export function ArchiveGroupCard({
  group,
  sort,
  locale,
  busy,
  pendingThreadIds,
  expanded,
  onExpandedChange,
  canLoadMore = false,
  isFetchingMore = false,
  onLoadMore,
  actions,
}: ArchiveGroupCardProps) {
  const { t } = useTranslation();
  const [limit, setLimit] = useState(ARCHIVE_GROUP_PAGE_SIZE);
  const groupMenuDisabled = busy || pendingThreadIds.size > 0;
  const hiddenLoadedCount = Math.max(0, group.threads.length - limit);
  const unloadedGroupCount = Math.max(
    0,
    group.totalCount - group.threads.length,
  );
  const remainingCount = hiddenLoadedCount + unloadedGroupCount;
  const showMoreVisible =
    hiddenLoadedCount > 0 || (unloadedGroupCount > 0 && canLoadMore);

  return (
    <section
      data-testid="archive-group"
      data-workspace-id={group.workspaceId ?? ""}
      className="min-w-0"
    >
      <Collapsible open={expanded} onOpenChange={onExpandedChange}>
        <div
          className={cn(
            "flex min-w-0 items-center gap-2 px-4 py-2.5 transition-colors",
            expanded
              ? "border-b border-border-subtle bg-surface hover:bg-surface-hover"
              : "bg-card hover:bg-hover",
          )}
        >
          <h3 className="min-w-0 flex-1">
            <CollapsibleTrigger
              render={
                <Pressable
                  type="button"
                  data-testid="archive-group-toggle"
                  className="flex w-full min-w-0 items-center gap-2 rounded-md py-0.5 text-left text-sm font-medium text-foreground"
                />
              }
            >
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-150",
                  expanded && "rotate-90",
                )}
              />
              <Folder
                aria-hidden="true"
                className="size-4 shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 truncate" title={group.workspacePath}>
                {group.workspaceName}
              </span>
              {!group.workspaceAvailable && (
                <StatusBadge tone="warning" className="shrink-0">
                  {t("archive.workspaceUnavailableSuffix")}
                </StatusBadge>
              )}
            </CollapsibleTrigger>
          </h3>

          <span className="shrink-0 font-mono text-xs tabular-nums text-subtle-foreground">
            {group.totalCount}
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
                  className="text-muted-foreground hover:text-foreground"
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
                  onClick={() => void actions.onRestoreGroup(group)}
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

        <SmoothCollapsibleContent>
          {expanded ? (
            <div className="divide-y divide-border-subtle bg-card">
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

              {showMoreVisible && (
                <div className="py-2 pr-4 pl-9.5">
                  <Button
                    type="button"
                    data-testid="archive-show-more"
                    variant="ghost"
                    size="sm"
                    disabled={isFetchingMore}
                    onClick={() => {
                      setLimit((n) => n + ARCHIVE_GROUP_PAGE_SIZE);
                      if (
                        hiddenLoadedCount === 0 &&
                        canLoadMore &&
                        onLoadMore
                      ) {
                        onLoadMore();
                      }
                    }}
                    className="w-full text-muted-foreground hover:text-foreground"
                  >
                    {isFetchingMore ? (
                      <AppSpinner
                        data-icon="inline-start"
                        className="size-3.5"
                      />
                    ) : null}
                    {t("archive.showMore", {
                      count: remainingCount,
                    })}
                  </Button>
                </div>
              )}
            </div>
          ) : null}
        </SmoothCollapsibleContent>
      </Collapsible>
    </section>
  );
}
