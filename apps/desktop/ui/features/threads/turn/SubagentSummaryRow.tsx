/**
 * Compact single-line Subagent summary row rendered inside the parent conversation timeline.
 * Expands inline via local state to show prompt preview, current step summary, and failure detail
 * without external subagent stores or side panes.
 */

import type { SubagentStatus, TurnItem } from "@pamu/contracts";
import { cn } from "cn";
import { Bot, ChevronRight, Square } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { Spinner } from "@/components/ui/spinner";
import type { TranslationKey } from "@/i18n";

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
  item: SubagentSummaryRowItem;
  canCancel?: boolean;
  cancelling?: boolean;
  onCancel?: () => void;
}

const STATUS_DOT_CLASSES: Record<SubagentStatus, string> = {
  pending: "bg-info",
  running: "bg-info",
  waiting: "bg-warning",
  idle: "bg-muted-foreground",
  completed: "bg-success",
  failed: "bg-destructive",
  cancelled: "bg-muted-foreground",
  interrupted: "bg-warning",
};

const STATUS_LABEL_KEYS: Record<SubagentStatus, TranslationKey> = {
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
          STATUS_DOT_CLASSES[status],
          isSubagentActiveStatus(status) && "animate-pulse",
        )}
      />
    </span>
  );
}

// Renders one collapsible single-line subagent summary card inline in the parent thread timeline.
export function SubagentSummaryRow({
  item,
  canCancel = false,
  cancelling = false,
  onCancel,
}: SubagentSummaryRowProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  const isActive = isSubagentActiveStatus(item.status);
  const statusLabel = t(STATUS_LABEL_KEYS[item.status]);
  const hasDetails = Boolean(item.promptPreview || item.summary || item.error);
  const showCancelButton =
    isActive && item.canCancel && Boolean(canCancel && onCancel);

  return (
    <div
      data-testid="subagent-summary-row"
      data-subagent-id={item.subagentId}
      data-subagent-status={item.status}
      className="flex flex-col gap-1"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Pressable
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          aria-label={`${item.name} ${item.taskTitle ?? ""} ${statusLabel}`.trim()}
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
            <span className="ml-auto shrink-0 text-xs text-subtle-foreground">
              {statusLabel}
            </span>
          )}
          <ChevronRight
            className={cn(
              "size-3.5 shrink-0 text-subtle-foreground transition-[opacity,transform]",
              expanded
                ? "rotate-90 opacity-100"
                : "opacity-0 group-hover/subagent:opacity-100 group-focus-visible/subagent:opacity-100",
            )}
          />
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

      {expanded && (
        <div
          data-testid="subagent-inline-detail"
          className="ml-7 flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface px-3 py-2 text-sm"
        >
          {item.promptPreview && (
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-medium text-muted-foreground">
                {t("subagents.promptLabel")}
              </span>
              <p className="whitespace-pre-wrap break-words text-foreground">
                {item.promptPreview}
              </p>
            </div>
          )}
          {item.summary && (
            <p className="whitespace-pre-wrap break-words text-muted-foreground">
              {item.summary}
            </p>
          )}
          {item.error && (
            <div className="flex flex-col gap-0.5 text-destructive">
              <span className="text-xs font-medium">
                {t("subagents.failureLabel")}
              </span>
              <p className="whitespace-pre-wrap break-words">{item.error}</p>
            </div>
          )}
          {!hasDetails && (
            <span className="text-xs text-subtle-foreground">
              {t("subagents.noDetailsHint")}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
