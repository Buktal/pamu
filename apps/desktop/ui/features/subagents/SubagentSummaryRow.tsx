/**
 * Surface 1: compact single-line Subagent summary row rendered inside the parent
 * conversation timeline. Clicking opens the read-only detail
 * tab in the right sibling side pane when detailed streams are available, or toggles a compact
 * inline disclosure for lightweight providers such as Pi.
 */

import type { SubagentStatus, ThreadSubagentSummary } from "@pamu/contracts";
import { Bot, ChevronRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TranslationKey } from "@/i18n";
import { cn } from "@/lib/utils";
import { isSubagentActiveStatus, useSubagentStore } from "./subagentStore";

export interface SubagentSummaryRowItem {
  id: string;
  subagentId: string;
  nativeSubagentId: string;
  name: string;
  role: string | null;
  taskTitle: string | null;
  status: SubagentStatus;
  summary: string | null;
  startedAt: number;
  endedAt: number | null;
}

export interface SubagentSummaryRowProps {
  threadId: string;
  item: SubagentSummaryRowItem;
  liveSummary?: ThreadSubagentSummary | null;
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

// Renders one parent-timeline single-line subagent summary with live step ticker and side-pane or inline inspection.
export function SubagentSummaryRow({
  threadId,
  item,
  liveSummary,
}: SubagentSummaryRowProps) {
  const { t } = useTranslation();
  const openSubagent = useSubagentStore((state) => state.openSubagent);
  const [inlineOpen, setInlineOpen] = useState(false);

  const status = liveSummary?.status ?? item.status;
  const name = liveSummary?.name ?? item.name;
  const taskTitle = liveSummary?.taskTitle ?? item.taskTitle;
  const currentStep = liveSummary?.currentStepSummary ?? item.summary;
  const hasDetailedStream = liveSummary ? liveSummary.hasDetailedStream : true;
  const isActive = isSubagentActiveStatus(status);
  const statusLabel = t(STATUS_LABEL_KEYS[status]);

  // Opens the right side pane for rich streams, or expands inline details for lightweight providers like Pi.
  const handleActivate = () => {
    if (hasDetailedStream) {
      openSubagent(threadId, item.subagentId);
      return;
    }
    setInlineOpen((prev) => !prev);
  };

  return (
    <div
      data-testid="subagent-summary-row"
      data-subagent-id={item.subagentId}
      data-subagent-status={status}
      className="flex flex-col gap-1"
    >
      <button
        type="button"
        onClick={handleActivate}
        aria-expanded={hasDetailedStream ? undefined : inlineOpen}
        aria-label={`${name} ${taskTitle ?? ""} ${statusLabel}`.trim()}
        className="group/subagent flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 text-left text-ui-control transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <SubagentStatusAvatar status={status} />
        <span className="shrink-0 font-medium text-info">{name}</span>
        {taskTitle && (
          <span className="min-w-0 truncate text-muted-foreground">
            {taskTitle}
          </span>
        )}
        {isActive && currentStep && currentStep !== taskTitle && (
          <span
            data-testid="subagent-live-step"
            className="min-w-0 truncate text-ui-sm text-subtle-foreground pamu-shimmer-text"
          >
            · {currentStep}
          </span>
        )}
        {!isActive && (
          <span className="ml-auto shrink-0 text-ui-xs text-subtle-foreground">
            {statusLabel}
          </span>
        )}
        <ChevronRight
          className={cn(
            "size-3.5 shrink-0 text-subtle-foreground transition-[opacity,transform]",
            !hasDetailedStream && inlineOpen
              ? "rotate-90 opacity-100"
              : "opacity-0 group-hover/subagent:opacity-100 group-focus-visible/subagent:opacity-100",
          )}
        />
      </button>

      {!hasDetailedStream && inlineOpen && (
        <div
          data-testid="subagent-lightweight-detail"
          className="ml-7 flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface px-3 py-2 text-ui-sm"
        >
          {liveSummary?.promptPreview && (
            <div className="flex flex-col gap-0.5">
              <span className="text-ui-xs font-medium text-muted-foreground">
                {t("subagents.promptLabel")}
              </span>
              <p className="whitespace-pre-wrap break-words text-foreground">
                {liveSummary.promptPreview}
              </p>
            </div>
          )}
          {currentStep && (
            <p className="whitespace-pre-wrap break-words text-muted-foreground">
              {currentStep}
            </p>
          )}
          <span className="text-ui-xs text-subtle-foreground">
            {t("subagents.lightweightNoStreamHint")}
          </span>
        </div>
      )}
    </div>
  );
}
