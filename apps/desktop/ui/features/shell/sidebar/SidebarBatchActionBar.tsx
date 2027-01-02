/**
 * Restrained floating bottom batch action bar rendered above the sidebar footer
 * whenever one or more active sidebar threads are multi-selected.
 */

import { Archive, CheckCheck, Pin, PinOff, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  GuardedActionButton,
  ShortcutTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";

export type SidebarBatchBusyAction = "archive" | "pin" | "delete" | null;

export interface SidebarBatchActionBarProps {
  selectedCount: number;
  archivableCount: number;
  allPinned: boolean;
  unreadCount: number;
  busyAction: SidebarBatchBusyAction;
  isMac: boolean;
  onArchive: () => void;
  onTogglePin: () => void;
  onMarkRead: () => void;
  onDelete: () => void;
  onClear: () => void;
}

// Renders one compact icon button with an accessible tooltip inside the floating batch action bar.
function BatchToolbarIconButton({
  testId,
  label,
  disabled,
  disabledReason,
  destructive = false,
  onClick,
  children,
}: {
  testId: string;
  label: string;
  disabled?: boolean;
  disabledReason?: string;
  destructive?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  const buttonClass = destructive
    ? "h-7 w-full rounded-md text-destructive-surface-foreground hover:bg-destructive-surface hover:text-destructive-surface-foreground"
    : "h-7 w-full rounded-md text-muted-foreground hover:bg-hover hover:text-foreground";

  if (disabled && disabledReason) {
    return (
      <GuardedActionButton
        type="button"
        variant="ghost"
        size="sm"
        data-testid={testId}
        aria-label={label}
        disabled
        disabledReason={disabledReason}
        tooltipSide="top"
        className={buttonClass}
      >
        {children}
      </GuardedActionButton>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={testId}
            aria-label={label}
            disabled={disabled}
            onClick={onClick}
            className={buttonClass}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <AppTooltipContent side="top">
        <span className="text-sm">{label}</span>
      </AppTooltipContent>
    </Tooltip>
  );
}

// Floating bottom bar exposing Archive, Pin/Unpin, Mark read, and confirmed Delete for selected chats.
export function SidebarBatchActionBar({
  selectedCount,
  archivableCount,
  allPinned,
  unreadCount,
  busyAction,
  isMac,
  onArchive,
  onTogglePin,
  onMarkRead,
  onDelete,
  onClear,
}: SidebarBatchActionBarProps) {
  const { t } = useTranslation();
  if (selectedCount === 0) return null;

  const isBusy = busyAction !== null;
  const pinLabel = allPinned
    ? t("sidebar.unpinThread")
    : t("sidebar.pinThread");
  const archiveBlocked = archivableCount === 0;
  const markReadEmpty = unreadCount === 0;

  return (
    <section
      aria-label={t("sidebar.batchActionsRegion")}
      data-testid="sidebar-batch-bar"
      className="mr-1.5 mb-1.5 ml-2.5 flex shrink-0 flex-col gap-1.5 rounded-xl border border-border bg-popover p-2 text-popover-foreground shadow-md"
    >
      <div className="flex min-w-0 items-center justify-between gap-1 pl-1">
        <span
          data-testid="sidebar-batch-count"
          className="min-w-0 truncate text-sm font-medium text-foreground tabular-nums"
        >
          {t("sidebar.batchSelectedCount", { count: selectedCount })}
        </span>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid="sidebar-batch-clear"
                aria-label={t("sidebar.batchClearSelection")}
                disabled={isBusy}
                onClick={onClear}
                className="shrink-0 text-muted-foreground hover:bg-hover hover:text-foreground"
              />
            }
          >
            <X className="size-3.5" />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <ShortcutTooltipContent
              label={t("sidebar.batchClearSelection")}
              shortcut="Esc"
              isMac={isMac}
            />
          </AppTooltipContent>
        </Tooltip>
      </div>

      <div className="grid grid-cols-4 gap-1">
        <BatchToolbarIconButton
          testId="sidebar-batch-archive"
          label={t("sidebar.archiveThread")}
          disabled={isBusy || archiveBlocked}
          disabledReason={
            archiveBlocked ? t("sidebar.archiveBlockedRunning") : undefined
          }
          onClick={onArchive}
        >
          {busyAction === "archive" ? (
            <AppSpinner className="size-3.5" />
          ) : (
            <Archive className="size-3.5" />
          )}
        </BatchToolbarIconButton>

        <BatchToolbarIconButton
          testId="sidebar-batch-pin"
          label={pinLabel}
          disabled={isBusy}
          onClick={onTogglePin}
        >
          {busyAction === "pin" ? (
            <AppSpinner className="size-3.5" />
          ) : allPinned ? (
            <PinOff className="size-3.5" />
          ) : (
            <Pin className="size-3.5" />
          )}
        </BatchToolbarIconButton>

        <BatchToolbarIconButton
          testId="sidebar-batch-mark-read"
          label={t("sidebar.batchMarkRead")}
          disabled={isBusy || markReadEmpty}
          disabledReason={
            markReadEmpty ? t("sidebar.batchMarkReadEmpty") : undefined
          }
          onClick={onMarkRead}
        >
          <CheckCheck className="size-3.5" />
        </BatchToolbarIconButton>

        <BatchToolbarIconButton
          testId="sidebar-batch-delete"
          label={t("sidebar.deleteThread")}
          disabled={isBusy}
          destructive
          onClick={onDelete}
        >
          {busyAction === "delete" ? (
            <AppSpinner className="size-3.5" />
          ) : (
            <Trash2 className="size-3.5" />
          )}
        </BatchToolbarIconButton>
      </div>
    </section>
  );
}
