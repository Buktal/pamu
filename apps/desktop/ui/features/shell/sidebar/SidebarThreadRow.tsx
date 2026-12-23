/**
 * Renders one thread row inside a workspace sidebar group.
 * Supports pinned indicators, right-click and hover `···` menus, and CJK-IME-safe inline renaming.
 */

import {
  type ForkThreadTarget,
  MAX_THREAD_TITLE_CHARS,
  type Thread,
  type ThreadExportFormat,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  Archive,
  FileCode2,
  FileText,
  FolderGit2,
  FolderOpen,
  GitFork,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppDropdownMenuSubContent,
  AppDropdownMenuSubTrigger,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import type { ForkAvailability } from "@/features/threads";
import { validateThreadTitleInput } from "@/features/workspace";
import { SidebarWorktreeIndicator } from "@/features/workspace/worktree-creation";
import { formatRelativeTime } from "@/lib/format";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import { isImeComposing } from "@/lib/shortcuts";
import {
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
    dotClassName: "animate-pulse bg-info",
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
  isGitRepo?: boolean;
  forkAvailability?: ForkAvailability;
  isForking?: boolean;
  locale: string;
  onSelect: () => void;
  onRename: (thread: Thread, title: string) => Promise<boolean>;
  onFork?: (thread: Thread, target: ForkThreadTarget) => Promise<void>;
  onTogglePin: (thread: Thread, pinned: boolean) => Promise<void>;
  onArchive: (thread: Thread) => Promise<void>;
  onExport: (thread: Thread, format: ThreadExportFormat) => Promise<void>;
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
  if (liveStatus !== "idle") {
    const indicator = LIVE_STATUS_INDICATOR[liveStatus];
    const label = t(indicator.labelKey);
    return (
      <span
        role="img"
        data-testid={`thread-status-dot-${liveStatus}`}
        aria-label={label}
        title={label}
        className={cn("size-2 shrink-0 rounded-full", indicator.dotClassName)}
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

// Renders the inline rename input with validation feedback for a thread row.
function SidebarThreadRenameInput({
  inputRef,
  draftTitle,
  savingRename,
  renameError,
  onChangeTitle,
  onKeyDown,
  onBlur,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  draftTitle: string;
  savingRename: boolean;
  renameError: string | null;
  onChangeTitle: (value: string) => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  onBlur: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1 px-1 py-0.5">
      <Input
        ref={inputRef}
        type="text"
        value={draftTitle}
        maxLength={MAX_THREAD_TITLE_CHARS + 20}
        disabled={savingRename}
        aria-label={t("sidebar.renameInputLabel")}
        aria-invalid={renameError !== null}
        onChange={(event) => onChangeTitle(event.target.value)}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
        className={cn(
          "h-7 w-full min-w-0 rounded-md border bg-input px-2 text-sm text-foreground md:text-sm focus-visible:ring-1",
          renameError
            ? "border-destructive focus-visible:ring-destructive"
            : "border-input-border focus-visible:border-ring focus-visible:ring-ring",
        )}
      />
      {renameError && (
        <span className="px-1 text-xs text-destructive">{renameError}</span>
      )}
    </div>
  );
}

// Renders the Fork menu item or Git-worktree target submenu inside the thread action menu.
function SidebarThreadForkMenuItem({
  thread,
  isGitRepo,
  forkAvailability,
  isForking,
  onFork,
  onCloseMenu,
}: {
  thread: Thread;
  isGitRepo: boolean;
  forkAvailability?: ForkAvailability;
  isForking: boolean;
  onFork: (thread: Thread, target: ForkThreadTarget) => Promise<void>;
  onCloseMenu: () => void;
}) {
  const { t } = useTranslation();
  const forkAllowed = forkAvailability?.allowed ?? true;
  if (isGitRepo && !isForking && forkAllowed) {
    return (
      <DropdownMenuSub>
        <AppDropdownMenuSubTrigger
          data-testid="sidebar-fork-submenu-trigger"
          className="gap-2 px-2 py-1.5"
        >
          <GitFork className="size-3.5" />
          <span>{t("sidebar.forkThread")}</span>
        </AppDropdownMenuSubTrigger>
        <AppDropdownMenuSubContent
          data-testid="sidebar-fork-submenu"
          className="w-60"
        >
          <AppDropdownMenuItem
            data-testid="sidebar-fork-current-root"
            onClick={() => {
              onCloseMenu();
              void onFork(thread, "current_root");
            }}
            className="gap-2 px-2 py-1.5"
          >
            <FolderOpen className="size-3.5 shrink-0" />
            <span>{t("thread.forkTargetCurrentRoot")}</span>
          </AppDropdownMenuItem>
          <AppDropdownMenuItem
            data-testid="sidebar-fork-new-worktree"
            onClick={() => {
              onCloseMenu();
              void onFork(thread, "new_worktree");
            }}
            className="gap-2 px-2 py-1.5"
          >
            <FolderGit2 className="size-3.5 shrink-0" />
            <span>{t("thread.forkTargetNewWorktree")}</span>
          </AppDropdownMenuItem>
        </AppDropdownMenuSubContent>
      </DropdownMenuSub>
    );
  }

  return (
    <AppDropdownMenuItem
      data-testid="sidebar-fork-thread"
      disabled={isForking || !forkAllowed}
      title={
        forkAvailability?.disabledReasonKey
          ? t(forkAvailability.disabledReasonKey)
          : undefined
      }
      onClick={() => {
        if (isForking || !forkAllowed) return;
        onCloseMenu();
        void onFork(thread, "current_root");
      }}
      className="gap-2 px-2 py-1.5"
    >
      {isForking ? (
        <Spinner className="size-3.5" />
      ) : (
        <GitFork className="size-3.5" />
      )}
      <span>
        {isForking ? t("sidebar.forkThreadCreating") : t("sidebar.forkThread")}
      </span>
    </AppDropdownMenuItem>
  );
}

// Renders the overflow and context action menu for a sidebar thread row.
function SidebarThreadActionMenu({
  thread,
  isPinned,
  menuOpen,
  onMenuOpenChange,
  isGitRepo,
  forkAvailability,
  isForking,
  onBeginRename,
  onFork,
  onTogglePin,
  onArchive,
  onExport,
  onRequestDelete,
}: {
  thread: Thread;
  isPinned: boolean;
  menuOpen: boolean;
  onMenuOpenChange: (open: boolean) => void;
  isGitRepo: boolean;
  forkAvailability?: ForkAvailability;
  isForking: boolean;
  onBeginRename: () => void;
  onFork?: (thread: Thread, target: ForkThreadTarget) => Promise<void>;
  onTogglePin: (thread: Thread, pinned: boolean) => Promise<void>;
  onArchive: (thread: Thread) => Promise<void>;
  onExport: (thread: Thread, format: ThreadExportFormat) => Promise<void>;
  onRequestDelete: (thread: Thread) => void;
}) {
  const { t } = useTranslation();
  return (
    <DropdownMenu open={menuOpen} onOpenChange={onMenuOpenChange}>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("sidebar.threadMoreActions")}
            onClick={(event) => event.stopPropagation()}
            className={cn(
              "absolute right-0 text-muted-foreground transition-opacity hover:text-foreground focus-visible:opacity-100",
              menuOpen
                ? "opacity-100"
                : "opacity-0 group-hover/thread:opacity-100 group-focus-within/thread:opacity-100",
            )}
          />
        }
      >
        <MoreHorizontal className="size-3.5" />
      </DropdownMenuTrigger>

      <AppDropdownMenuContent
        align="end"
        side="bottom"
        sideOffset={4}
        className="w-48"
      >
        <DropdownMenuGroup>
          <AppDropdownMenuItem
            onClick={onBeginRename}
            className="gap-2 px-2 py-1.5"
          >
            <Pencil className="size-3.5" />
            <span>{t("sidebar.renameThread")}</span>
          </AppDropdownMenuItem>

          {onFork && (
            <SidebarThreadForkMenuItem
              thread={thread}
              isGitRepo={isGitRepo}
              forkAvailability={forkAvailability}
              isForking={isForking}
              onFork={onFork}
              onCloseMenu={() => onMenuOpenChange(false)}
            />
          )}

          <AppDropdownMenuItem
            onClick={() => void onTogglePin(thread, !isPinned)}
            className="gap-2 px-2 py-1.5"
          >
            {isPinned ? (
              <>
                <PinOff className="size-3.5" />
                <span>{t("sidebar.unpinThread")}</span>
              </>
            ) : (
              <>
                <Pin className="size-3.5" />
                <span>{t("sidebar.pinThread")}</span>
              </>
            )}
          </AppDropdownMenuItem>

          <AppDropdownMenuItem
            onClick={() => void onArchive(thread)}
            className="gap-2 px-2 py-1.5"
          >
            <Archive className="size-3.5" />
            <span>{t("sidebar.archiveThread")}</span>
          </AppDropdownMenuItem>
        </DropdownMenuGroup>

        <DropdownMenuSeparator />

        <DropdownMenuGroup>
          <AppDropdownMenuItem
            data-testid="sidebar-export-markdown"
            onClick={() => void onExport(thread, "markdown")}
            className="gap-2 px-2 py-1.5"
          >
            <FileText className="size-3.5" />
            <span>{t("sidebar.exportMarkdown")}</span>
          </AppDropdownMenuItem>

          <AppDropdownMenuItem
            data-testid="sidebar-export-json"
            onClick={() => void onExport(thread, "json")}
            className="gap-2 px-2 py-1.5"
          >
            <FileCode2 className="size-3.5" />
            <span>{t("sidebar.exportJson")}</span>
          </AppDropdownMenuItem>
        </DropdownMenuGroup>

        <DropdownMenuSeparator />

        <DropdownMenuGroup>
          <AppDropdownMenuItem
            variant="destructive"
            onClick={() => onRequestDelete(thread)}
            className="gap-2 px-2 py-1.5"
          >
            <Trash2 className="size-3.5" />
            <span>{t("sidebar.deleteThread")}</span>
          </AppDropdownMenuItem>
        </DropdownMenuGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}

// Displays a single sidebar session item with inline rename and context/overflow action menu.
export function SidebarThreadRow({
  thread,
  isSelected,
  liveStatus: liveStatusOverride,
  isGitRepo = false,
  forkAvailability,
  isForking = false,
  locale,
  onSelect,
  onRename,
  onFork,
  onTogglePin,
  onArchive,
  onExport,
  onRequestDelete,
}: SidebarThreadRowProps) {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [savingRename, setSavingRename] = useState(false);
  const [titleOverflowing, setTitleOverflowing] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const titleRef = useRef<HTMLSpanElement | null>(null);
  // Prevents blur from re-submitting or fighting an explicit Enter/Escape resolution.
  const renameSettledRef = useRef(false);

  const isPinned = thread.pinnedAt !== null;
  const storeLiveStatus = useThreadActivityStore((state) =>
    resolveThreadLiveStatus(state, thread.id),
  );
  const liveStatus = liveStatusOverride ?? storeLiveStatus;
  const providerLabel = providerDisplayLabel(thread.provider.provider);
  const displayTitle =
    thread.title ??
    t("sidebar.newThreadFallbackTitle", {
      provider: providerLabel,
    });

  useEffect(() => {
    if (!editing) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [editing]);

  // Tracks horizontal title overflow so soft right-edge fade masks apply only when clipped.
  useEffect(() => {
    if (editing || displayTitle.length === 0) {
      setTitleOverflowing(false);
      return;
    }
    const el = titleRef.current;
    if (!el) return;
    const check = () => {
      setTitleOverflowing(el.scrollWidth > el.clientWidth + 1);
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [displayTitle, editing]);

  // Enters inline rename mode pre-populated with the thread's current title.
  const beginRename = () => {
    renameSettledRef.current = false;
    setMenuOpen(false);
    setDraftTitle(thread.title ?? "");
    setRenameError(null);
    setEditing(true);
  };

  // Cancels inline editing and restores the persisted title.
  const cancelRename = () => {
    renameSettledRef.current = true;
    setEditing(false);
    setRenameError(null);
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
      setRenameError(
        validation.reason === "empty"
          ? t("sidebar.renameEmptyError")
          : t("sidebar.renameTooLongError"),
      );
      inputRef.current?.focus();
      return;
    }

    if (thread.titleLocked && validation.title === thread.title) {
      cancelRename();
      return;
    }

    renameSettledRef.current = true;
    setSavingRename(true);
    setRenameError(null);
    const saved = await onRename(thread, validation.title);
    setSavingRename(false);
    if (saved) {
      setEditing(false);
    } else {
      renameSettledRef.current = false;
      setRenameError(t("errors.renameThreadFailed"));
      inputRef.current?.focus();
    }
  };

  // Handles Enter/Escape inside the rename field while yielding to active CJK IME composition.
  const handleRenameKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>,
  ) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void commitRename(false);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelRename();
    }
  };

  // Opens the session action menu on right-click along the session row button.
  const handleContextMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (editing) return;
    event.preventDefault();
    setMenuOpen(true);
  };

  if (editing) {
    return (
      <SidebarThreadRenameInput
        inputRef={inputRef}
        draftTitle={draftTitle}
        savingRename={savingRename}
        renameError={renameError}
        onChangeTitle={(value) => {
          setDraftTitle(value);
          if (renameError) setRenameError(null);
        }}
        onKeyDown={handleRenameKeyDown}
        onBlur={() => void commitRename(true)}
      />
    );
  }

  return (
    <div
      className={cn(
        "group/thread relative flex h-8 w-full items-center gap-2 rounded-lg pl-2.5 pr-1 text-foreground transition-colors",
        isSelected ? "bg-selected" : "hover:bg-sidebar-accent",
      )}
    >
      <Pressable
        type="button"
        onClick={onSelect}
        onContextMenu={handleContextMenu}
        title={displayTitle}
        className="flex h-full min-w-0 flex-1 items-center gap-2 text-left text-base font-normal text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          <SidebarThreadLeadingIcon
            liveStatus={liveStatus}
            isPinned={isPinned}
          />
        </span>
        <span
          ref={titleRef}
          className={cn(
            "min-w-0 flex-1 overflow-hidden whitespace-nowrap text-base font-normal text-foreground",
            titleOverflowing && "pamu-sidebar-fade-mask",
          )}
        >
          {displayTitle}
        </span>
      </Pressable>

      <SidebarWorktreeIndicator thread={thread} />

      <div className="relative flex shrink-0 items-center">
        <span
          className={cn(
            "mr-1 font-sans text-sm text-muted-foreground tabular-nums transition-opacity",
            menuOpen
              ? "opacity-0"
              : "group-hover/thread:opacity-0 group-focus-within/thread:opacity-0",
          )}
        >
          {formatRelativeTime(thread.updatedAt, locale)}
        </span>

        <SidebarThreadActionMenu
          thread={thread}
          isPinned={isPinned}
          menuOpen={menuOpen}
          onMenuOpenChange={setMenuOpen}
          isGitRepo={isGitRepo}
          forkAvailability={forkAvailability}
          isForking={isForking}
          onBeginRename={beginRename}
          onFork={onFork}
          onTogglePin={onTogglePin}
          onArchive={onArchive}
          onExport={onExport}
          onRequestDelete={onRequestDelete}
        />
      </div>
    </div>
  );
}
