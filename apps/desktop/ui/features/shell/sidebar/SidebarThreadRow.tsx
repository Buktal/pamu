/**
 * Renders one thread row inside a workspace sidebar group.
 * Shows compact relative timestamps at rest, swaps to a single hover Archive button
 * (disabled while running), opens the shared right-click context menu, and supports CJK-IME-safe rename.
 */

import type {
  ForkThreadTarget,
  HostPlatform,
  Thread,
  ThreadExportFormat,
} from "@pamu/contracts";
import { cn } from "cn";
import { Archive, Pin } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { threadProjectionStore } from "@/agent/projection";
import { Button, Pressable } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import {
  buildSharedThreadMenuCallbacks,
  InlineThreadRenameInput,
  isThreadArchiveBlocked,
  resolveThreadExecutionPath,
  ThreadActionContextMenuContent,
  useInlineThreadRename,
} from "@/features/shell/thread-menu";
import type { ForkAvailability } from "@/features/threads/fork";
import { SidebarWorktreeIndicator } from "@/features/workspace/worktree-creation";
import { formatRelativeTime } from "@/lib/format";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import {
  resolveThreadLiveStatus,
  type ThreadLiveStatus,
  useThreadActivityStore,
} from "@/state";
import { resolveSidebarThreadTimestamp } from "./relativeTimeClock";

const LIVE_STATUS_INDICATOR: Record<
  Exclude<ThreadLiveStatus, "idle">,
  {
    labelKey:
      | "sidebar.statusPendingApproval"
      | "sidebar.statusRunning"
      | "sidebar.statusUnreadFailed"
      | "sidebar.statusUnreadComplete";
    dotClassName: string;
  }
> = {
  "pending-approval": {
    labelKey: "sidebar.statusPendingApproval",
    dotClassName: "bg-warning",
  },
  running: {
    labelKey: "sidebar.statusRunning",
    dotClassName: "bg-info",
  },
  "unread-failed": {
    labelKey: "sidebar.statusUnreadFailed",
    dotClassName: "bg-destructive",
  },
  "unread-complete": {
    labelKey: "sidebar.statusUnreadComplete",
    dotClassName: "bg-success",
  },
};

interface SidebarThreadRowProps {
  thread: Thread;
  isSelected: boolean;
  liveStatus?: ThreadLiveStatus;
  platform?: HostPlatform;
  logFilePath?: string | null;
  hostActionsAvailable?: boolean;
  workspaceAvailable?: boolean;
  isGitRepo?: boolean;
  forkAvailability?: ForkAvailability;
  isForking?: boolean;
  isExporting?: boolean;
  locale: string;
  nowMs?: number;
  onSelect: () => void;
  onRename: (thread: Thread, title: string) => Promise<boolean>;
  onFork?: (thread: Thread, target: ForkThreadTarget) => Promise<void>;
  onTogglePin: (thread: Thread, pinned: boolean) => Promise<void>;
  onArchive: (thread: Thread) => Promise<void>;
  onExport?: (thread: Thread, format: ThreadExportFormat) => void;
  onReportBug?: () => void;
  onRequestDelete: (thread: Thread) => void;
}

// Renders the leading live activity dot or pinned badge slot for a sidebar thread row.
function SidebarThreadLeadingIcon({
  liveStatus,
  isPinned,
}: {
  liveStatus: ThreadLiveStatus;
  isPinned: boolean;
}) {
  const { t } = useTranslation();
  if (liveStatus === "running") {
    const label = t(LIVE_STATUS_INDICATOR.running.labelKey);
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              role="img"
              data-testid="thread-status-dot-running"
              aria-label={label}
              className="flex size-3.5 shrink-0 items-center justify-center text-info"
            />
          }
        >
          <AppSpinner className="size-3" />
        </TooltipTrigger>
        <AppTooltipContent side="right">
          <span className="text-sm">{label}</span>
        </AppTooltipContent>
      </Tooltip>
    );
  }
  if (liveStatus !== "idle") {
    const indicator = LIVE_STATUS_INDICATOR[liveStatus];
    const label = t(indicator.labelKey);
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              role="img"
              data-testid={`thread-status-dot-${liveStatus}`}
              aria-label={label}
              className={cn(
                "size-2 shrink-0 rounded-full",
                indicator.dotClassName,
              )}
            />
          }
        />
        <AppTooltipContent side="right">
          <span className="text-sm">{label}</span>
        </AppTooltipContent>
      </Tooltip>
    );
  }
  if (isPinned) {
    return (
      <Pin
        aria-label={t("sidebar.pinnedBadge")}
        className="size-3.5 shrink-0 text-muted-foreground"
      />
    );
  }
  return null;
}

// Renders the trailing timestamp swapped on hover or keyboard focus for a quick Archive button.
function SidebarThreadTrailingSlot({
  updatedAt,
  locale,
  nowMs,
  archiveBlocked,
  onArchive,
}: {
  updatedAt: number;
  locale: string;
  nowMs: number;
  archiveBlocked: boolean;
  onArchive: () => void;
}) {
  const { t } = useTranslation();
  const tooltipLabel = archiveBlocked
    ? t("sidebar.archiveBlockedRunning")
    : t("sidebar.archiveThread");

  return (
    <div className="relative flex min-w-7 shrink-0 items-center justify-end">
      <span
        data-testid="sidebar-thread-timestamp"
        className="mr-1 font-sans text-sm text-subtle-foreground tabular-nums transition-opacity group-hover/thread:pointer-events-none group-hover/thread:opacity-0 group-has-[:focus-visible]/thread:pointer-events-none group-has-[:focus-visible]/thread:opacity-0"
      >
        {formatRelativeTime(updatedAt, locale, nowMs)}
      </span>

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="sidebar-thread-hover-archive"
              aria-label={t("sidebar.archiveThread")}
              aria-disabled={archiveBlocked || undefined}
              onClick={(event) => {
                event.stopPropagation();
                if (archiveBlocked) return;
                onArchive();
              }}
              className={cn(
                "absolute right-0 text-muted-foreground opacity-0 transition-opacity group-has-[:focus-visible]/thread:opacity-100 focus-visible:opacity-100",
                archiveBlocked
                  ? "cursor-not-allowed group-hover/thread:opacity-40"
                  : "hover:text-foreground group-hover/thread:opacity-100",
              )}
            />
          }
        >
          <Archive className="size-3.5" />
        </TooltipTrigger>
        <AppTooltipContent side="top">
          <span className="text-sm">{tooltipLabel}</span>
        </AppTooltipContent>
      </Tooltip>
    </div>
  );
}

// Displays a single sidebar session item with inline rename, hover Archive, and shared context menu.
export function SidebarThreadRow({
  thread,
  isSelected,
  liveStatus: liveStatusOverride,
  platform = "windows",
  logFilePath = null,
  hostActionsAvailable = false,
  workspaceAvailable = true,
  isGitRepo = false,
  forkAvailability,
  isForking = false,
  isExporting = false,
  locale,
  nowMs,
  onSelect,
  onRename,
  onFork,
  onTogglePin,
  onArchive,
  onExport,
  onReportBug,
  onRequestDelete,
}: SidebarThreadRowProps) {
  const { t } = useTranslation();
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const rename = useInlineThreadRename({
    thread,
    onRename,
    onBeginRename: () => setContextMenuOpen(false),
  });

  const isPinned = thread.pinnedAt !== null;
  const storeLiveStatus = useThreadActivityStore((state) =>
    resolveThreadLiveStatus(state, thread.id),
  );
  const liveStatus = liveStatusOverride ?? storeLiveStatus;
  const archiveBlocked = isThreadArchiveBlocked(liveStatus);
  const providerLabel = providerDisplayLabel(thread.provider.provider);
  const displayTitle =
    thread.title ??
    t("sidebar.newThreadFallbackTitle", {
      provider: providerLabel,
    });

  if (rename.editing) {
    return (
      <div className="px-1 py-0.5">
        <InlineThreadRenameInput
          {...rename.inputProps}
          className="h-8 w-full min-w-0"
        />
      </div>
    );
  }

  const effectiveNowMs = nowMs ?? Date.now();
  const effectiveUpdatedAt = resolveSidebarThreadTimestamp(
    thread.updatedAt,
    liveStatus,
    effectiveNowMs,
  );
  const executionPath = resolveThreadExecutionPath(thread);
  const sharedMenuCallbacks = buildSharedThreadMenuCallbacks({
    thread,
    snapshot:
      threadProjectionStore.getState().projections[thread.id]?.snapshot ?? null,
    executionPath,
    logFilePath,
    workspaceAvailable,
    hostActionsAvailable,
  });

  const rowContent = (
    <div
      className={cn(
        "group/thread relative flex h-8 w-full items-center gap-2 rounded-lg pl-2.5 pr-1.5 text-foreground transition-colors",
        isSelected
          ? "bg-selected"
          : contextMenuOpen
            ? "bg-sidebar-accent"
            : "hover:bg-sidebar-accent",
      )}
    >
      <Pressable
        type="button"
        onClick={(event) => {
          if (event.detail > 1) return;
          onSelect();
        }}
        onDoubleClick={rename.beginRename}
        title={displayTitle}
        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md text-left text-base font-normal text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          <SidebarThreadLeadingIcon
            liveStatus={liveStatus}
            isPinned={isPinned}
          />
        </span>
        <span className="pamu-sidebar-fade-mask min-w-0 flex-1 overflow-hidden text-base font-normal whitespace-nowrap text-foreground">
          {displayTitle}
        </span>
      </Pressable>

      <SidebarWorktreeIndicator thread={thread} />

      <SidebarThreadTrailingSlot
        updatedAt={effectiveUpdatedAt}
        locale={locale}
        nowMs={effectiveNowMs}
        archiveBlocked={archiveBlocked}
        onArchive={() => void onArchive(thread)}
      />
    </div>
  );

  return (
    <ContextMenu open={contextMenuOpen} onOpenChange={setContextMenuOpen}>
      <ContextMenuTrigger render={rowContent} />
      <ThreadActionContextMenuContent
        thread={thread}
        liveStatus={liveStatus}
        platform={platform}
        logFilePath={logFilePath}
        hostActionsAvailable={hostActionsAvailable}
        workspaceAvailable={workspaceAvailable}
        isGitRepo={isGitRepo}
        forkAvailability={forkAvailability}
        isForking={isForking}
        isExporting={isExporting}
        onTogglePin={onTogglePin}
        onBeginRename={rename.beginRename}
        onFork={onFork}
        onArchive={onArchive}
        {...sharedMenuCallbacks}
        onExport={onExport}
        onReportBug={onReportBug ?? sharedMenuCallbacks.onReportBug}
        onRequestDelete={onRequestDelete}
      />
    </ContextMenu>
  );
}
