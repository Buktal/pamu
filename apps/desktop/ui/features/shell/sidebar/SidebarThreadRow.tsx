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
  Workspace,
} from "@pamu/contracts";
import { cn } from "cn";
import { Archive, Check, Pin, Plug } from "lucide-react";
import { type MouseEvent, memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { threadProjectionStore } from "@/agent/projection";
import { Button, Pressable } from "@/components/Button";
import { AppCheckbox } from "@/components/FormField";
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
import type {
  ForkAvailability,
  ForkThreadOptions,
} from "@/features/threads/fork";
import { workspaceGitStore } from "@/features/workspace/git";
import { SidebarWorktreeIndicator } from "@/features/workspace/worktree-creation";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { formatRelativeTime } from "@/lib/format";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import {
  resolveThreadLiveStatus,
  type ThreadLiveStatus,
  useThreadActivityStore,
} from "@/state";
import {
  resolveSidebarThreadTimestamp,
  useRelativeTimeNow,
} from "./relativeTimeClock";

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
  workspace?: Workspace;
  isSelected: boolean;
  selectionMode?: boolean;
  isBulkSelected?: boolean;
  isMultiSelected?: boolean;
  isMultiSelectMode?: boolean;
  liveStatus?: ThreadLiveStatus;
  platform?: HostPlatform;
  logFilePath?: string | null;
  hostActionsAvailable?: boolean;
  workspaceAvailable?: boolean;
  isGitRepo?: boolean;
  forkAvailability?: ForkAvailability;
  resolveForkAvailability?: (
    thread: Thread,
    workspace: Workspace,
  ) => ForkAvailability;
  isForking?: boolean;
  isExporting?: boolean;
  locale: string;
  nowMs?: number;
  onSelect: (thread: Thread, event?: MouseEvent<HTMLButtonElement>) => void;
  onToggleBulkSelect?: (thread: Thread, shiftKey: boolean) => void;
  onEditTags?: (thread: Thread) => void;
  onRename: (thread: Thread, title: string) => Promise<boolean>;
  onFork?: (
    thread: Thread,
    target: ForkThreadTarget,
    options?: ForkThreadOptions,
  ) => Promise<void>;
  onTogglePin: (thread: Thread, pinned: boolean) => Promise<void>;
  onArchive: (thread: Thread) => Promise<void>;
  onExport?: (thread: Thread, format: ThreadExportFormat) => void;
  onReportBug?: () => void;
  onRequestDelete: (thread: Thread) => void;
}

// Renders the leading live activity dot, selection check, or pinned badge slot for a sidebar thread row.
function SidebarThreadLeadingIcon({
  liveStatus,
  isPinned,
  isMultiSelected,
}: {
  liveStatus: ThreadLiveStatus;
  isPinned: boolean;
  isMultiSelected: boolean;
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
  if (isMultiSelected) {
    return (
      <Check
        aria-hidden="true"
        className="size-3.5 shrink-0 text-primary-surface-foreground"
      />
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

const TIMESTAMP_CLASS_NAME =
  "mr-1 font-sans text-sm text-subtle-foreground tabular-nums transition-opacity group-hover/thread:pointer-events-none group-hover/thread:opacity-0 group-has-[:focus-visible]/thread:pointer-events-none group-has-[:focus-visible]/thread:opacity-0";
const TIMESTAMP_STATIC_CLASS_NAME =
  "mr-1 font-sans text-sm text-subtle-foreground tabular-nums";

// Renders one formatted relative-time span for a resolved timestamp snapshot.
function TimestampText({
  updatedAt,
  liveStatus,
  locale,
  nowMs,
  keepVisible = false,
}: {
  updatedAt: number;
  liveStatus: ThreadLiveStatus;
  locale: string;
  nowMs: number;
  keepVisible?: boolean;
}) {
  const effectiveUpdatedAt = resolveSidebarThreadTimestamp(
    updatedAt,
    liveStatus,
    nowMs,
  );
  return (
    <span
      data-testid="sidebar-thread-timestamp"
      className={
        keepVisible ? TIMESTAMP_STATIC_CLASS_NAME : TIMESTAMP_CLASS_NAME
      }
    >
      {formatRelativeTime(effectiveUpdatedAt, locale, nowMs)}
    </span>
  );
}

// Subscribes only the timestamp leaf to the shared relative-time clock when no fixed override is supplied.
function LiveSidebarThreadTimestamp({
  updatedAt,
  liveStatus,
  locale,
  keepVisible = false,
}: {
  updatedAt: number;
  liveStatus: ThreadLiveStatus;
  locale: string;
  keepVisible?: boolean;
}) {
  const nowMs = useRelativeTimeNow();
  return (
    <TimestampText
      updatedAt={updatedAt}
      liveStatus={liveStatus}
      locale={locale}
      nowMs={nowMs}
      keepVisible={keepVisible}
    />
  );
}

// Renders either a deterministic timestamp (when `nowMs` is passed) or delegates to the live-clock leaf.
function SidebarThreadTimestamp({
  updatedAt,
  liveStatus,
  locale,
  nowMs,
  keepVisible = false,
}: {
  updatedAt: number;
  liveStatus: ThreadLiveStatus;
  locale: string;
  nowMs?: number;
  keepVisible?: boolean;
}) {
  if (nowMs === undefined) {
    return (
      <LiveSidebarThreadTimestamp
        updatedAt={updatedAt}
        liveStatus={liveStatus}
        locale={locale}
        keepVisible={keepVisible}
      />
    );
  }
  return (
    <TimestampText
      updatedAt={updatedAt}
      liveStatus={liveStatus}
      locale={locale}
      nowMs={nowMs}
      keepVisible={keepVisible}
    />
  );
}

// Renders the trailing timestamp swapped on hover or keyboard focus for a quick Archive button.
function SidebarThreadTrailingSlot({
  updatedAt,
  liveStatus,
  locale,
  nowMs,
  archiveBlocked,
  hideQuickArchive = false,
  onArchive,
}: {
  updatedAt: number;
  liveStatus: ThreadLiveStatus;
  locale: string;
  nowMs?: number;
  archiveBlocked: boolean;
  hideQuickArchive?: boolean;
  onArchive: () => void;
}) {
  const { t } = useTranslation();
  const tooltipLabel = archiveBlocked
    ? t("sidebar.archiveBlockedRunning")
    : t("sidebar.archiveThread");

  return (
    <div className="relative flex min-w-7 shrink-0 items-center justify-end">
      <SidebarThreadTimestamp
        updatedAt={updatedAt}
        liveStatus={liveStatus}
        locale={locale}
        nowMs={nowMs}
        keepVisible={hideQuickArchive}
      />

      {!hideQuickArchive && (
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
      )}
    </div>
  );
}

// Renders up to one compact inline tag chip plus a "+N" overflow badge on a sidebar thread row.
function SidebarThreadTagChips({ tags }: { tags?: readonly string[] }) {
  if (!tags || tags.length === 0) return null;
  const firstTag = tags[0];
  if (!firstTag) return null;
  const extraCount = tags.length - 1;
  return (
    <span className="flex shrink-0 items-center gap-1">
      <span
        data-testid="sidebar-thread-tag"
        title={tags.map((tag) => `#${tag}`).join(" ")}
        className="max-w-18 truncate rounded-full border border-border/60 bg-surface-recessed px-1.5 py-0 text-xs leading-4 text-muted-foreground"
      >
        #{firstTag}
      </span>
      {extraCount > 0 ? (
        <span
          data-testid="sidebar-thread-tag-overflow"
          className="text-xs leading-4 text-subtle-foreground tabular-nums"
        >
          +{extraCount}
        </span>
      ) : null}
    </span>
  );
}

// Renders a subtle monochrome source icon with tooltip for threads created by external MCP clients.
function SidebarThreadMcpSourceIndicator({ thread }: { thread: Thread }) {
  const { t } = useTranslation();
  if (thread.origin !== "mcp_external") return null;
  const caller = thread.mcpCallerLabel?.trim() || null;
  const label = caller
    ? t("sidebar.mcpExternalSourceWithClient", { client: caller })
    : t("sidebar.mcpExternalSource");

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            data-testid="sidebar-thread-mcp-source"
            aria-label={label}
            className="flex size-4 shrink-0 items-center justify-center text-subtle-foreground"
          />
        }
      >
        <Plug className="size-3" />
      </TooltipTrigger>
      <AppTooltipContent side="top">
        <span className="text-sm">{label}</span>
      </AppTooltipContent>
    </Tooltip>
  );
}

interface SidebarThreadRowContextMenuProps {
  thread: Thread;
  workspace?: Workspace;
  liveStatus: ThreadLiveStatus;
  platform: HostPlatform;
  logFilePath: string | null;
  hostActionsAvailable: boolean;
  workspaceAvailable: boolean;
  isGitRepo: boolean;
  forkAvailability?: ForkAvailability;
  resolveForkAvailability?: (
    thread: Thread,
    workspace: Workspace,
  ) => ForkAvailability;
  isForking: boolean;
  isExporting: boolean;
  onTogglePin: (thread: Thread, pinned: boolean) => Promise<void>;
  onBeginRename: () => void;
  onEditTags?: (thread: Thread) => void;
  onFork?: (
    thread: Thread,
    target: ForkThreadTarget,
    options?: ForkThreadOptions,
  ) => Promise<void>;
  onArchive: (thread: Thread) => Promise<void>;
  onExport?: (thread: Thread, format: ThreadExportFormat) => void;
  onReportBug?: () => void;
  onRequestDelete: (thread: Thread) => void;
}

// Lazily builds shared menu callbacks and mounts context menu content only while the row menu is open.
function SidebarThreadRowContextMenu({
  thread,
  workspace,
  liveStatus,
  platform,
  logFilePath,
  hostActionsAvailable,
  workspaceAvailable,
  isGitRepo,
  forkAvailability,
  resolveForkAvailability,
  isForking,
  isExporting,
  onTogglePin,
  onBeginRename,
  onEditTags,
  onFork,
  onArchive,
  onExport,
  onReportBug,
  onRequestDelete,
}: SidebarThreadRowContextMenuProps) {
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
  const resolvedForkAvailability =
    forkAvailability ??
    (workspace ? resolveForkAvailability?.(thread, workspace) : undefined);
  const gitState = workspaceGitStore.getState();
  const threadRootKey = thread.workspaceId
    ? buildExecutionRootKey(thread.workspaceId, thread.worktreePath)
    : null;
  const canCarryUncommittedChanges =
    isGitRepo &&
    threadRootKey !== null &&
    gitState.rootKey === threadRootKey &&
    Boolean(
      gitState.status?.summary.available && gitState.status.summary.dirty,
    );

  return (
    <ThreadActionContextMenuContent
      thread={thread}
      liveStatus={liveStatus}
      platform={platform}
      logFilePath={logFilePath}
      hostActionsAvailable={hostActionsAvailable}
      workspaceAvailable={workspaceAvailable}
      isGitRepo={isGitRepo}
      canCarryUncommittedChanges={canCarryUncommittedChanges}
      forkAvailability={resolvedForkAvailability}
      isForking={isForking}
      isExporting={isExporting}
      onTogglePin={onTogglePin}
      onBeginRename={onBeginRename}
      onEditTags={onEditTags}
      onFork={onFork}
      onArchive={onArchive}
      {...sharedMenuCallbacks}
      onExport={onExport}
      onReportBug={onReportBug ?? sharedMenuCallbacks.onReportBug}
      onRequestDelete={onRequestDelete}
    />
  );
}

// Displays a single sidebar session item with inline rename, hover Archive, and lazily mounted context menu.
export const SidebarThreadRow = memo(function SidebarThreadRow({
  thread,
  workspace,
  isSelected,
  selectionMode = false,
  isBulkSelected = false,
  isMultiSelected = false,
  isMultiSelectMode = false,
  liveStatus: liveStatusOverride,
  platform = "windows",
  logFilePath = null,
  hostActionsAvailable = false,
  workspaceAvailable = true,
  isGitRepo = false,
  forkAvailability,
  resolveForkAvailability,
  isForking = false,
  isExporting = false,
  locale,
  nowMs,
  onSelect,
  onToggleBulkSelect,
  onEditTags,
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

  const rowContent = (
    <div
      data-testid="sidebar-thread-row"
      data-thread-id={thread.id}
      data-thread-row-id={thread.id}
      data-bulk-selected={isBulkSelected ? "true" : undefined}
      data-multi-selected={isMultiSelected ? "true" : undefined}
      className={cn(
        "group/thread relative flex h-8 w-full items-center gap-1.5 rounded-lg pl-2.5 pr-1.5 text-foreground transition-colors",
        selectionMode && isBulkSelected
          ? "bg-primary-surface/60"
          : isMultiSelected
            ? "bg-primary-surface ring-1 ring-inset ring-primary/30"
            : isSelected
              ? "bg-selected"
              : contextMenuOpen
                ? "bg-sidebar-accent"
                : "hover:bg-sidebar-accent",
      )}
    >
      {selectionMode ? (
        <AppCheckbox
          data-testid="sidebar-thread-checkbox"
          checked={isBulkSelected}
          aria-label={t("sidebar.selectThreadAria", { title: displayTitle })}
          onClick={(event) => {
            event.stopPropagation();
            onToggleBulkSelect?.(thread, event.shiftKey);
          }}
          onCheckedChange={() => {}}
          className="size-3.5 shrink-0"
        />
      ) : null}

      <Pressable
        type="button"
        aria-pressed={isMultiSelectMode ? isMultiSelected : undefined}
        onClick={(event) => {
          if (selectionMode) {
            onToggleBulkSelect?.(thread, event.shiftKey);
            return;
          }
          const hasModifier = event.shiftKey || event.ctrlKey || event.metaKey;
          if (event.detail > 1 && !hasModifier) return;
          if (event.shiftKey) event.preventDefault();
          onSelect(thread, event);
        }}
        onKeyDown={(event) => {
          if (!selectionMode) return;
          if (event.key === " ") {
            event.preventDefault();
            onToggleBulkSelect?.(thread, event.shiftKey);
          }
        }}
        onDoubleClick={(event) => {
          if (
            selectionMode ||
            isMultiSelectMode ||
            event.shiftKey ||
            event.ctrlKey ||
            event.metaKey
          ) {
            return;
          }
          rename.beginRename();
        }}
        title={displayTitle}
        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md text-left text-base font-normal text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          <SidebarThreadLeadingIcon
            liveStatus={liveStatus}
            isPinned={isPinned}
            isMultiSelected={isMultiSelected}
          />
        </span>
        <span className="pamu-sidebar-fade-mask min-w-0 flex-1 overflow-hidden text-base font-normal whitespace-nowrap text-foreground">
          {displayTitle}
        </span>
      </Pressable>

      <SidebarThreadTagChips tags={thread.tags} />
      <SidebarThreadMcpSourceIndicator thread={thread} />
      <SidebarWorktreeIndicator thread={thread} />

      <SidebarThreadTrailingSlot
        updatedAt={thread.updatedAt}
        liveStatus={liveStatus}
        locale={locale}
        nowMs={nowMs}
        archiveBlocked={archiveBlocked}
        hideQuickArchive={isMultiSelectMode || selectionMode}
        onArchive={() => void onArchive(thread)}
      />
    </div>
  );

  return (
    <ContextMenu open={contextMenuOpen} onOpenChange={setContextMenuOpen}>
      <ContextMenuTrigger render={rowContent} />
      {contextMenuOpen ? (
        <SidebarThreadRowContextMenu
          thread={thread}
          workspace={workspace}
          liveStatus={liveStatus}
          platform={platform}
          logFilePath={logFilePath}
          hostActionsAvailable={hostActionsAvailable}
          workspaceAvailable={workspaceAvailable}
          isGitRepo={isGitRepo}
          forkAvailability={forkAvailability}
          resolveForkAvailability={resolveForkAvailability}
          isForking={isForking}
          isExporting={isExporting}
          onTogglePin={onTogglePin}
          onBeginRename={rename.beginRename}
          onEditTags={onEditTags}
          onFork={onFork}
          onArchive={onArchive}
          onExport={onExport}
          onReportBug={onReportBug}
          onRequestDelete={onRequestDelete}
        />
      ) : null}
    </ContextMenu>
  );
});
