/**
 * Renders one thread row inside a workspace sidebar group.
 * Shows compact relative timestamps at rest, swaps to a single hover Archive button
 * (disabled while running), opens the shared right-click context menu, and supports CJK-IME-safe rename.
 */

import {
  type ForkThreadTarget,
  type HostPlatform,
  MAX_THREAD_TITLE_CHARS,
  type Thread,
  type ThreadExportFormat,
} from "@pamu/contracts";
import { cn } from "cn";
import { Archive, Pin } from "lucide-react";
import { useEffect, useRef, useState } from "react";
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
import { Input } from "@/components/ui/input";
import {
  buildSharedThreadMenuCallbacks,
  isThreadArchiveBlocked,
  resolveThreadExecutionPath,
  ThreadActionContextMenuContent,
} from "@/features/shell/thread-menu";
import type { ForkAvailability } from "@/features/threads/fork";
import { validateThreadTitleInput } from "@/features/workspace/workspaceUtils";
import { SidebarWorktreeIndicator } from "@/features/workspace/worktree-creation";
import { formatRelativeTime } from "@/lib/format";
import { createImeCompositionGuard, type ImeCompositionGuard } from "@/lib/ime";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import { isImeComposing } from "@/lib/shortcuts";
import {
  appToast,
  resolveThreadLiveStatus,
  type ThreadLiveStatus,
  useThreadActivityStore,
} from "@/state";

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

// Renders the inline rename input; validation errors surface via toast so row height stays fixed.
function SidebarThreadRenameInput({
  inputRef,
  draftTitle,
  savingRename,
  hasError,
  onChangeTitle,
  onCompositionStart,
  onCompositionEnd,
  onKeyDown,
  onBlur,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  draftTitle: string;
  savingRename: boolean;
  hasError: boolean;
  onChangeTitle: (value: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  onBlur: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="px-1 py-0.5">
      <Input
        ref={inputRef}
        type="text"
        value={draftTitle}
        maxLength={MAX_THREAD_TITLE_CHARS + 20}
        disabled={savingRename}
        aria-label={t("sidebar.renameInputLabel")}
        aria-invalid={hasError}
        onChange={(event) => onChangeTitle(event.target.value)}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
        className={cn(
          "h-8 w-full min-w-0 rounded-md border bg-input px-2 text-base text-foreground md:text-base focus-visible:ring-1",
          hasError
            ? "border-destructive focus-visible:ring-destructive"
            : "border-input-border focus-visible:border-ring focus-visible:ring-ring",
        )}
      />
    </div>
  );
}

// Renders the trailing timestamp swapped on hover or keyboard focus for a quick Archive button.
function SidebarThreadTrailingSlot({
  updatedAt,
  locale,
  archiveBlocked,
  onArchive,
}: {
  updatedAt: number;
  locale: string;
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
        {formatRelativeTime(updatedAt, locale)}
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
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [hasRenameError, setHasRenameError] = useState(false);
  const [savingRename, setSavingRename] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const imeGuardRef = useRef<ImeCompositionGuard>(createImeCompositionGuard());
  // Prevents blur from re-submitting or fighting an explicit Enter/Escape resolution.
  const renameSettledRef = useRef(false);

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

  useEffect(() => {
    if (!editing) {
      imeGuardRef.current.reset();
      return;
    }
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [editing]);

  // Enters inline rename mode pre-populated with the thread's current title.
  const beginRename = () => {
    renameSettledRef.current = false;
    setContextMenuOpen(false);
    setDraftTitle(thread.title ?? "");
    setHasRenameError(false);
    setEditing(true);
  };

  // Cancels inline editing and restores the persisted title.
  const cancelRename = () => {
    renameSettledRef.current = true;
    setEditing(false);
    setHasRenameError(false);
  };

  // Validates and persists the inline rename input, returning focus on validation failure.
  const commitRename = async (allowEmptyCancel: boolean) => {
    if (savingRename || renameSettledRef.current) return;
    const validation = validateThreadTitleInput(draftTitle);
    if (!validation.ok) {
      if (allowEmptyCancel && validation.reason === "empty") {
        cancelRename();
        return;
      }
      setHasRenameError(true);
      appToast.error(
        validation.reason === "empty"
          ? t("sidebar.renameEmptyError")
          : t("sidebar.renameTooLongError", { max: MAX_THREAD_TITLE_CHARS }),
      );
      inputRef.current?.focus();
      return;
    }

    if (thread.isTitleLocked && validation.title === thread.title) {
      cancelRename();
      return;
    }

    renameSettledRef.current = true;
    setSavingRename(true);
    setHasRenameError(false);
    const saved = await onRename(thread, validation.title);
    setSavingRename(false);
    if (saved) {
      setEditing(false);
    } else {
      renameSettledRef.current = false;
      setHasRenameError(true);
      appToast.error(t("errors.renameThreadFailed"));
      inputRef.current?.focus();
    }
  };

  // Handles Enter/Escape inside the rename field while yielding to active or just-ended CJK IME composition.
  const handleRenameKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>,
  ) => {
    if (
      isImeComposing(event.nativeEvent) ||
      imeGuardRef.current.isComposingOrRecentlyEnded()
    ) {
      return;
    }
    if (event.key === "Enter") {
      if (event.repeat) return;
      event.preventDefault();
      void commitRename(false);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelRename();
    }
  };

  if (editing) {
    return (
      <SidebarThreadRenameInput
        inputRef={inputRef}
        draftTitle={draftTitle}
        savingRename={savingRename}
        hasError={hasRenameError}
        onChangeTitle={(value) => {
          setDraftTitle(value);
          if (hasRenameError) setHasRenameError(false);
        }}
        onCompositionStart={() => imeGuardRef.current.onCompositionStart()}
        onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
        onKeyDown={handleRenameKeyDown}
        onBlur={() => void commitRename(true)}
      />
    );
  }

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
        onDoubleClick={beginRename}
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
        updatedAt={thread.updatedAt}
        locale={locale}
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
        onBeginRename={beginRename}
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
