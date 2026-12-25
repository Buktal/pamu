/**
 * Renders one collapsible workspace group inside Settings -> Archive Management.
 * Displays group counts, bulk actions menu, clickable rows for read-only opening, and batched expansion.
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
import { type ReactNode, useState } from "react";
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
  isArchiveGroupExpanded,
} from "./archiveUtils";

/** Number of archived rows rendered per workspace group before showing "Show more". */
const ARCHIVE_GROUP_PAGE_SIZE = 50;

interface ArchiveGroupCardProps {
  group: ArchiveWorkspaceGroup;
  sort: ArchivedThreadSort;
  locale: string;
  busy: boolean;
  defaultOpen?: boolean;
  isFiltered?: boolean;
  onOpenThread: (thread: Thread) => void;
  onRestoreThread: (thread: Thread) => Promise<void>;
  onRestoreGroup: (threads: Thread[]) => Promise<void>;
  onRequestDeleteThread: (thread: Thread) => void;
  onRequestDeleteGroup: (group: ArchiveWorkspaceGroup) => void;
  renderThreadExtraActions?: (
    thread: Thread,
    options: { busy: boolean },
  ) => ReactNode;
}

// Collapsible workspace archive section listing archived threads with bulk controls.
export function ArchiveGroupCard({
  group,
  sort,
  locale,
  busy,
  defaultOpen = false,
  isFiltered = false,
  onOpenThread,
  onRestoreThread,
  onRestoreGroup,
  onRequestDeleteThread,
  onRequestDeleteGroup,
  renderThreadExtraActions,
}: ArchiveGroupCardProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(defaultOpen);
  const [limit, setLimit] = useState(ARCHIVE_GROUP_PAGE_SIZE);
  const isExpanded = isArchiveGroupExpanded(open, isFiltered);

  const groupLabel = group.workspaceAvailable
    ? group.workspaceName
    : `${group.workspaceName} · ${t("archive.workspaceUnavailableSuffix")}`;

  return (
    <section
      data-testid="archive-group"
      data-workspace-id={group.workspaceId ?? ""}
      className="min-w-0"
    >
      <Collapsible
        open={isExpanded}
        onOpenChange={() => setOpen((prev) => !prev)}
      >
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
                  isExpanded && "rotate-90",
                )}
              />
            </CollapsibleTrigger>
          </h3>

          <span className="shrink-0 font-mono text-sm tabular-nums text-muted-foreground">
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
                  disabled={busy}
                  aria-label={t("archive.groupActions", {
                    name: group.workspaceName,
                  })}
                  className="text-muted-foreground"
                />
              }
            >
              <MoreHorizontal className="size-4" />
            </DropdownMenuTrigger>
            <AppDropdownMenuContent
              align="end"
              side="bottom"
              sideOffset={4}
              className="w-44"
            >
              <DropdownMenuGroup>
                <AppDropdownMenuItem
                  data-testid="archive-group-restore"
                  onClick={() => void onRestoreGroup(group.threads)}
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
                  onClick={() => onRequestDeleteGroup(group)}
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
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface px-4">
            {group.threads.slice(0, limit).map((thread) => {
              const providerLabel = providerDisplayLabel(
                thread.provider.provider,
              );
              const displayTitle =
                thread.title ??
                t("sidebar.newThreadFallbackTitle", {
                  provider: providerLabel,
                });
              const timestamp =
                sort === "createdAt" ? thread.createdAt : thread.updatedAt;

              return (
                <div
                  key={thread.id}
                  data-testid="archive-thread-row"
                  data-thread-id={thread.id}
                  className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 py-3 sm:flex-nowrap"
                >
                  <Pressable
                    type="button"
                    onClick={() => onOpenThread(thread)}
                    className="group/row flex min-w-0 flex-1 basis-full flex-col gap-0.5 rounded-md text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:basis-auto"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className="min-w-0 truncate text-base font-medium text-foreground group-hover/row:underline"
                        title={displayTitle}
                      >
                        {displayTitle}
                      </span>
                      <StatusBadge
                        tone="neutral"
                        className="shrink-0 font-normal"
                      >
                        {providerLabel}
                      </StatusBadge>
                    </div>
                    <time
                      dateTime={
                        timestamp > 0 ? new Date(timestamp).toISOString() : ""
                      }
                      className="font-mono text-sm tabular-nums text-muted-foreground"
                    >
                      {formatArchiveTimestamp(timestamp, locale)}
                    </time>
                  </Pressable>

                  <div className="ml-auto flex shrink-0 items-center gap-2">
                    {renderThreadExtraActions?.(thread, { busy })}
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            data-testid="archive-row-delete"
                            size="icon-sm"
                            variant="ghost"
                            disabled={busy}
                            aria-label={t("archive.deleteSingleAria", {
                              title: displayTitle,
                            })}
                            onClick={() => onRequestDeleteThread(thread)}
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
                      disabled={busy}
                      onClick={() => void onRestoreThread(thread)}
                    >
                      {t("archive.restoreAction")}
                    </Button>
                  </div>
                </div>
              );
            })}

            {group.threads.length > limit && (
              <div className="py-2">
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
          </div>
        </SmoothCollapsibleContent>
      </Collapsible>
    </section>
  );
}
