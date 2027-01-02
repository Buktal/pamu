/**
 * Renders the fallback sidebar group for active threads not owned by any registered workspace.
 * Matches `WorkspaceSidebarGroup` rail geometry, collapse persistence, and thread pagination.
 */

import type { HostPlatform, Thread, ThreadExportFormat } from "@pamu/contracts";
import { cn } from "cn";
import { ChevronRight, Folder, FolderOpen } from "lucide-react";
import { type MouseEvent, memo, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  Collapsible,
  CollapsibleTrigger,
  SmoothCollapsibleContent,
} from "@/components/motion";
import {
  DEFAULT_VISIBLE_UNPINNED_THREADS,
  SHOW_MORE_THREADS_STEP,
  sliceVisibleWorkspaceThreads,
} from "@/features/workspace/workspaceUtils";
import { UNMATCHED_THREADS_GROUP_ID } from "@/state";
import { SidebarThreadRow } from "./SidebarThreadRow";

export interface UnmatchedThreadsSidebarGroupProps {
  threads: Thread[];
  activeThreadId: string | null;
  isCollapsed: boolean;
  showAllThreads?: boolean;
  selectionMode?: boolean;
  selectedThreadIds?: ReadonlySet<string>;
  locale: string;
  platform?: HostPlatform;
  logFilePath?: string | null;
  hostActionsAvailable: boolean;
  exportingThreadId?: string | null;
  onToggleCollapse: (groupId: string) => void;
  onSelectThread: (
    threadId: string,
    workspaceId: string | null,
    event?: MouseEvent<HTMLButtonElement>,
  ) => void;
  onToggleBulkSelectThread?: (thread: Thread, shiftKey: boolean) => void;
  onEditThreadTags?: (thread: Thread) => void;
  onRenameThread: (thread: Thread, title: string) => Promise<boolean>;
  onTogglePinThread: (thread: Thread, pinned: boolean) => Promise<void>;
  onArchiveThread: (thread: Thread) => Promise<void>;
  onExportThread?: (thread: Thread, format: ThreadExportFormat) => void;
  onRequestDeleteThread: (thread: Thread) => void;
}

// Collapsible fallback group surfacing unmatched active threads inside the workspace sidebar.
export const UnmatchedThreadsSidebarGroup = memo(
  function UnmatchedThreadsSidebarGroup({
    threads,
    activeThreadId,
    isCollapsed,
    showAllThreads = false,
    selectionMode = false,
    selectedThreadIds,
    locale,
    platform = "windows",
    logFilePath = null,
    hostActionsAvailable,
    exportingThreadId = null,
    onToggleCollapse,
    onSelectThread,
    onToggleBulkSelectThread,
    onEditThreadTags,
    onRenameThread,
    onTogglePinThread,
    onArchiveThread,
    onExportThread,
    onRequestDeleteThread,
  }: UnmatchedThreadsSidebarGroupProps) {
    const { t } = useTranslation();
    const [visibleUnpinnedLimit, setVisibleUnpinnedLimit] = useState(
      DEFAULT_VISIBLE_UNPINNED_THREADS,
    );
    const { visible, remainingCount } = sliceVisibleWorkspaceThreads(
      threads,
      visibleUnpinnedLimit,
      showAllThreads,
    );
    const handleSelectRow = useCallback(
      (thread: Thread, event?: MouseEvent<HTMLButtonElement>) =>
        onSelectThread(thread.id, thread.workspaceId, event),
      [onSelectThread],
    );

    if (threads.length === 0) return null;

    return (
      <div
        data-testid="sidebar-unmatched-threads-group"
        data-workspace-group-id={UNMATCHED_THREADS_GROUP_ID}
      >
        <Collapsible
          open={!isCollapsed}
          onOpenChange={() => onToggleCollapse(UNMATCHED_THREADS_GROUP_ID)}
          className="flex flex-col gap-0.5"
        >
          <div className="group/workspace mr-1.5 ml-2.5 flex h-8 min-w-0 items-center justify-between gap-1 rounded-lg pr-1.5 transition-colors hover:bg-sidebar-accent">
            <CollapsibleTrigger
              render={
                <Pressable
                  type="button"
                  className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg pr-1 pl-2.5 text-left text-base font-normal text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              }
            >
              <span
                aria-hidden="true"
                className="flex size-4 shrink-0 items-center justify-center"
              >
                {isCollapsed ? (
                  <Folder className="size-4 text-muted-foreground group-hover/workspace:hidden" />
                ) : (
                  <FolderOpen className="size-4 text-muted-foreground group-hover/workspace:hidden" />
                )}
                <ChevronRight
                  className={cn(
                    "hidden size-3.5 text-subtle-foreground transition-transform duration-150 group-hover/workspace:block motion-reduce:transition-none",
                    !isCollapsed && "rotate-90",
                  )}
                />
              </span>
              <span className="truncate">
                {t("sidebar.unmatchedThreadsGroup")}
              </span>
            </CollapsibleTrigger>
          </div>

          <SmoothCollapsibleContent innerClassName="flex flex-col gap-0.5 pt-1 pr-1.5 pl-2.5">
            {visible.map((thread) => (
              <SidebarThreadRow
                key={thread.id}
                thread={thread}
                isSelected={activeThreadId === thread.id}
                selectionMode={selectionMode}
                isBulkSelected={Boolean(selectedThreadIds?.has(thread.id))}
                platform={platform}
                logFilePath={logFilePath}
                hostActionsAvailable={hostActionsAvailable}
                workspaceAvailable={thread.executionRootAvailable}
                isGitRepo={false}
                isExporting={exportingThreadId === thread.id}
                locale={locale}
                onSelect={handleSelectRow}
                onToggleBulkSelect={onToggleBulkSelectThread}
                onEditTags={onEditThreadTags}
                onRename={onRenameThread}
                onTogglePin={onTogglePinThread}
                onArchive={onArchiveThread}
                onExport={onExportThread}
                onRequestDelete={onRequestDeleteThread}
              />
            ))}

            {remainingCount > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() =>
                  setVisibleUnpinnedLimit(
                    (prev) => prev + SHOW_MORE_THREADS_STEP,
                  )
                }
                className="ml-8.5 h-auto justify-start p-0 py-1 text-sm font-normal text-subtle-foreground hover:bg-transparent hover:text-foreground"
              >
                {t("sidebar.showMoreThreads", { count: remainingCount })}
              </Button>
            )}
          </SmoothCollapsibleContent>
        </Collapsible>
      </div>
    );
  },
);
