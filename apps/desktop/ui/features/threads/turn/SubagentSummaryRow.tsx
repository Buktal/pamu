/**
 * Compact single-line Subagent summary row rendered inside the parent conversation timeline.
 * Displays status avatar, name, role/task title, running shimmer step, and terminal/error badge;
 * clicking opens or focuses the corresponding read-only subagent detail tab in the right side pane.
 */

import type { SubagentStatus, TurnItem } from "@pamu/contracts";
import { cn } from "cn";
import { Bot, ChevronRight, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { Spinner } from "@/components/ui/spinner";
import type { TranslationKey } from "@/i18n";
import { useLayoutStore } from "@/state";

export type SubagentSummaryRowItem = Extract<
  TurnItem,
  { kind: "subagent_summary" }
>;

export interface SubagentRowControls {
  canCancel: boolean;
  cancellingIds: ReadonlySet<string>;
  onCancel: (nativeSubagentId: string) => void;
}

export interface SubagentSummaryRowProps {
  threadId?: string;
  turnId?: string;
  item: SubagentSummaryRowItem;
  canCancel?: boolean;
  cancelling?: boolean;
  onCancel?: () => void;
  onOpenDetail?: (item: SubagentSummaryRowItem) => void;
}

export const SUBAGENT_STATUS_DOT_CLASSES: Record<SubagentStatus, string> = {
  pending: "bg-info",
  running: "bg-info",
  waiting: "bg-warning",
  idle: "bg-muted-foreground",
  completed: "bg-success",
  failed: "bg-destructive",
  cancelled: "bg-muted-foreground",
  interrupted: "bg-warning",
};

export const SUBAGENT_STATUS_LABEL_KEYS: Record<
  SubagentStatus,
  TranslationKey
> = {
  pending: "subagents.statusPending",
  running: "subagents.statusRunning",
  waiting: "subagents.statusWaiting",
  idle: "subagents.statusIdle",
  completed: "subagents.statusCompleted",
  failed: "subagents.statusFailed",
  cancelled: "subagents.statusCancelled",
  interrupted: "subagents.statusInterrupted",
};

// Returns true while a subagent is pending, actively running, or waiting on user approval.
export function isSubagentActiveStatus(status: SubagentStatus): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

// Resolves a compact tab title for one subagent detail tab.
export function resolveSubagentTabTitle(item: SubagentSummaryRowItem): string {
  const name = item.name.trim();
  const title = item.taskTitle?.trim();
  if (name && title && title !== name) {
    return `${name} · ${title}`;
  }
  return name || title || item.nativeSubagentId;
}

// Compact square bot avatar with a corner status dot indicating live or terminal subagent state.
export function SubagentStatusAvatar({
  status,
  className,
}: {
  status: SubagentStatus;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "relative inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-primary-surface text-primary-surface-foreground",
        className,
      )}
    >
      <Bot className="size-3.5" />
      <span
        data-status={status}
        className={cn(
          "absolute -right-0.5 -bottom-0.5 size-2 rounded-full border border-background",
          SUBAGENT_STATUS_DOT_CLASSES[status],
          isSubagentActiveStatus(status) && "animate-pulse",
        )}
      />
    </span>
  );
}

// Renders one single-line subagent summary row that opens/focuses a read-only detail tab in the side pane.
export function SubagentSummaryRow({
  threadId = "",
  turnId = "",
  item,
  canCancel = false,
  cancelling = false,
  onCancel,
  onOpenDetail,
}: SubagentSummaryRowProps) {
  const { t } = useTranslation();

  const isActive = isSubagentActiveStatus(item.status);
  const statusLabel = t(SUBAGENT_STATUS_LABEL_KEYS[item.status]);
  const showCancelButton =
    isActive && item.canCancel && Boolean(canCancel && onCancel);

  const handleOpenDetail = () => {
    if (onOpenDetail) {
      onOpenDetail(item);
      return;
    }
    if (!threadId) return;
    useLayoutStore.getState().openSubagentTab({
      threadId,
      turnId,
      itemId: item.id,
      subagentId: item.subagentId,
      nativeSubagentId: item.nativeSubagentId,
      title: resolveSubagentTabTitle(item),
    });
  };

  return (
    <div
      data-testid="subagent-summary-row"
      data-subagent-id={item.subagentId}
      data-subagent-status={item.status}
      className="flex min-w-0 items-center gap-1.5"
    >
      <Pressable
        type="button"
        data-testid="subagent-summary-open-button"
        onClick={handleOpenDetail}
        aria-label={t("subagents.openDetailAria", { name: item.name })}
        className="group/subagent flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 text-left text-sm transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <SubagentStatusAvatar status={item.status} />
        <span className="shrink-0 font-medium text-info">{item.name}</span>
        {item.role && (
          <span className="shrink-0 rounded-sm bg-panel px-1.5 py-0 text-xs text-muted-foreground">
            {item.role}
          </span>
        )}
        {item.taskTitle && (
          <span className="min-w-0 truncate text-muted-foreground">
            {item.taskTitle}
          </span>
        )}
        {isActive && item.summary && item.summary !== item.taskTitle && (
          <span
            data-testid="subagent-live-step"
            className="min-w-0 truncate text-sm text-subtle-foreground pamu-shimmer-text"
          >
            · {item.summary}
          </span>
        )}
        {!isActive && (
          <span
            className={cn(
              "ml-auto shrink-0 text-xs",
              item.status === "failed"
                ? "font-medium text-destructive"
                : "text-subtle-foreground",
            )}
          >
            {statusLabel}
          </span>
        )}
        <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground opacity-0 transition-opacity group-hover/subagent:opacity-100 group-focus-visible/subagent:opacity-100" />
      </Pressable>

      {showCancelButton && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid={`subagent-cancel-${item.nativeSubagentId}`}
          aria-label={t("subagents.stopActionAria", { name: item.name })}
          disabled={cancelling}
          onClick={onCancel}
          className="shrink-0 gap-1 text-muted-foreground hover:text-foreground"
        >
          {cancelling ? (
            <Spinner className="size-3" />
          ) : (
            <Square className="size-2.5 fill-current" />
          )}
          <span>
            {cancelling
              ? t("subagents.stoppingStatus")
              : t("subagents.stopAction")}
          </span>
        </Button>
      )}
    </div>
  );
}
