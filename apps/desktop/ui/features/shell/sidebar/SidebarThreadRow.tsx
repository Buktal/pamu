/**
 * Renders one thread row inside a workspace sidebar group.
 * Supports pinned indicators, right-click and hover `···` menus, and CJK-IME-safe inline renaming.
 */

import {
  type ForkThreadTarget,
  MAX_THREAD_TITLE_CHARS,
  type Thread,
} from "@pamu/contracts";
import { cn } from "cn";
import { Pin } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import type { ForkAvailability } from "@/features/threads/fork";
import { validateThreadTitleInput } from "@/features/workspace/workspaceUtils";
import { SidebarWorktreeIndicator } from "@/features/workspace/worktree-creation";
import { formatRelativeTime } from "@/lib/format";
import { createImeCompositionGuard, type ImeCompositionGuard } from "@/lib/ime";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import { isImeComposing } from "@/lib/shortcuts";
import {
  resolveThreadLiveStatus,
  type ThreadLiveStatus,
  useThreadActivityStore,
} from "@/state";
import {
  SidebarThreadActionMenu,
  SidebarThreadContextMenuContent,
} from "./SidebarThreadMenu";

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

// Renders the inline rename input with validation feedback for a thread row.
function SidebarThreadRenameInput({
  inputRef,
  errorId,
  draftTitle,
  savingRename,
  renameError,
  onChangeTitle,
  onCompositionStart,
  onCompositionEnd,
  onKeyDown,
  onBlur,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  errorId: string;
  draftTitle: string;
  savingRename: boolean;
  renameError: string | null;
  onChangeTitle: (value: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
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
        aria-describedby={renameError ? errorId : undefined}
        onChange={(event) => onChangeTitle(event.target.value)}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
        className={cn(
          "h-8 w-full min-w-0 rounded-md border bg-input px-2 text-base text-foreground md:text-base focus-visible:ring-1",
          renameError
            ? "border-destructive focus-visible:ring-destructive"
            : "border-input-border focus-visible:border-ring focus-visible:ring-ring",
        )}
      />
      {renameError && (
        <span
          id={errorId}
          role="alert"
          className="px-1 text-xs text-destructive-surface-foreground"
        >
          {renameError}
        </span>
      )}
    </div>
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
  onRequestDelete,
}: SidebarThreadRowProps) {
  const { t } = useTranslation();
  const renameErrorId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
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
        errorId={renameErrorId}
        draftTitle={draftTitle}
        savingRename={savingRename}
        renameError={renameError}
        onChangeTitle={(value) => {
          setDraftTitle(value);
          if (renameError) setRenameError(null);
        }}
        onCompositionStart={() => imeGuardRef.current.onCompositionStart()}
        onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
        onKeyDown={handleRenameKeyDown}
        onBlur={() => void commitRename(true)}
      />
    );
  }

  const rowContent = (
    <div
      className={cn(
        "group/thread relative flex h-8 w-full items-center gap-2 rounded-lg pl-2.5 pr-1.5 text-foreground transition-colors",
        isSelected
          ? "bg-selected"
          : menuOpen || contextMenuOpen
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

      <div className="relative flex min-w-7 shrink-0 items-center justify-end">
        <span
          data-testid="sidebar-thread-timestamp"
          className={cn(
            "mr-1 font-sans text-sm text-subtle-foreground tabular-nums transition-opacity",
            menuOpen
              ? "pointer-events-none opacity-0"
              : "group-hover/thread:pointer-events-none group-hover/thread:opacity-0 group-has-[:focus-visible]/thread:pointer-events-none group-has-[:focus-visible]/thread:opacity-0",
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
          onRequestDelete={onRequestDelete}
        />
      </div>
    </div>
  );

  return (
    <ContextMenu open={contextMenuOpen} onOpenChange={setContextMenuOpen}>
      <ContextMenuTrigger render={rowContent} />
      <SidebarThreadContextMenuContent
        thread={thread}
        isPinned={isPinned}
        isGitRepo={isGitRepo}
        forkAvailability={forkAvailability}
        isForking={isForking}
        onBeginRename={beginRename}
        onFork={onFork}
        onTogglePin={onTogglePin}
        onArchive={onArchive}
        onRequestDelete={onRequestDelete}
      />
    </ContextMenu>
  );
}
