/**
 * Read-only subagent detail pane rendered inside a dynamic side-pane tab.
 * Projects live and persisted `TurnItem::SubagentSummary` fields directly from `useThreadProjection`
 * with bounded trace rendering, honest summary-only fallback, omission notices, and optional Stop action.
 */

import type { SubagentTraceEntry, ThreadSnapshot } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  Brain,
  Info,
  ListTodo,
  Square,
  Wrench,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cancelSubagent } from "@/agent/client";
import { useThreadProjection } from "@/agent/projection";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { MarkdownContent } from "@/components/markdown";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Spinner } from "@/components/ui/spinner";
import { appToast, type SubagentSidePaneTab } from "@/state";
import {
  isSubagentActiveStatus,
  SUBAGENT_STATUS_LABEL_KEYS,
  SubagentStatusAvatar,
  type SubagentSummaryRowItem,
} from "./SubagentSummaryRow";
import { ToolKindIcon, ToolProgressBar } from "./ToolCallRow";

// Resolves the live or persisted `TurnItem::SubagentSummary` matching one open subagent tab.
export function findSubagentSummaryInSnapshot(
  snapshot: ThreadSnapshot | null | undefined,
  tab: Pick<SubagentSidePaneTab, "turnId" | "itemId" | "subagentId">,
): SubagentSummaryRowItem | null {
  if (!snapshot) return null;
  for (const turn of snapshot.turns) {
    if (tab.turnId && turn.id !== tab.turnId) continue;
    for (const item of turn.items) {
      if (
        item.kind === "subagent_summary" &&
        (item.id === tab.itemId || item.subagentId === tab.subagentId)
      ) {
        return item;
      }
    }
  }
  // Fallback scan across all loaded turns if turnId changed or was omitted.
  for (const turn of snapshot.turns) {
    for (const item of turn.items) {
      if (
        item.kind === "subagent_summary" &&
        (item.id === tab.itemId || item.subagentId === tab.subagentId)
      ) {
        return item;
      }
    }
  }
  return null;
}

// Renders one bounded read-only subagent trace entry using existing Markdown and tool styling.
function SubagentTraceEntryCard({
  entry,
  streaming,
}: {
  entry: SubagentTraceEntry;
  streaming: boolean;
}) {
  const { t } = useTranslation();

  if (entry.kind === "assistant_text") {
    return (
      <div
        data-testid="subagent-trace-entry"
        data-trace-kind="assistant_text"
        className="flex flex-col gap-1"
      >
        {entry.text && (
          <MarkdownContent
            content={entry.text}
            streaming={streaming && !entry.completed}
          />
        )}
        {entry.truncated && (
          <span className="text-xs text-subtle-foreground">
            {t("subagents.detailTruncatedNotice")}
          </span>
        )}
      </div>
    );
  }

  if (entry.kind === "reasoning") {
    return (
      <div
        data-testid="subagent-trace-entry"
        data-trace-kind="reasoning"
        className="flex flex-col gap-1 rounded-xl border border-border-subtle bg-surface px-3 py-2 text-sm text-muted-foreground"
      >
        <div className="flex items-center gap-1.5 text-xs font-medium text-subtle-foreground">
          <Brain className="size-3.5 shrink-0" />
          <span>{entry.title ?? t("thread.reasoningLabel")}</span>
        </div>
        {entry.text && (
          <div className="whitespace-pre-wrap break-words">{entry.text}</div>
        )}
      </div>
    );
  }

  if (entry.kind === "tool_call") {
    const running = entry.status === "running" && !entry.completed;
    const failed = entry.status === "failed";
    return (
      <div
        data-testid="subagent-trace-entry"
        data-trace-kind="tool_call"
        className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-panel p-2.5 text-sm"
      >
        <div className="flex min-w-0 items-center gap-2">
          {entry.toolKind ? (
            <ToolKindIcon
              kind={entry.toolKind}
              className={cn(
                "text-subtle-foreground",
                failed && "text-destructive",
              )}
            />
          ) : (
            <Wrench className="size-3.5 shrink-0 text-subtle-foreground" />
          )}
          <span
            className={cn(
              "min-w-0 flex-1 truncate font-medium text-foreground",
              running && "pamu-shimmer-text",
            )}
          >
            {entry.title ?? entry.toolName ?? t("thread.toolKindOther")}
          </span>
          {entry.status && (
            <StatusBadge
              tone={
                failed
                  ? "destructive"
                  : entry.status === "completed"
                    ? "success"
                    : "neutral"
              }
            >
              {entry.status === "failed"
                ? t("thread.toolStatusFailed")
                : entry.status === "interrupted"
                  ? t("thread.toolStatusInterrupted")
                  : entry.status === "completed"
                    ? t("thread.planCapsuleCompleted")
                    : t("thread.planCapsuleRunning")}
            </StatusBadge>
          )}
        </div>
        {running && <ToolProgressBar testId="subagent-trace-tool-progress" />}
        {entry.inputPreview && (
          <pre className="pamu-code-body m-0 max-h-36 overflow-auto rounded-lg border border-border-subtle bg-surface px-2.5 py-1.5 font-mono whitespace-pre-wrap break-words text-foreground">
            {entry.inputPreview}
          </pre>
        )}
        {entry.output && (
          <pre className="pamu-code-body m-0 max-h-48 overflow-auto rounded-lg border border-border-subtle bg-surface px-2.5 py-1.5 font-mono whitespace-pre-wrap break-words text-muted-foreground">
            {entry.output}
          </pre>
        )}
        {entry.error && (
          <div className="rounded-lg border border-destructive bg-destructive-surface px-2.5 py-1.5 text-xs whitespace-pre-wrap break-words text-destructive-surface-foreground">
            {entry.error}
          </div>
        )}
        {entry.truncated && (
          <span className="text-xs text-subtle-foreground">
            {t("subagents.detailTruncatedNotice")}
          </span>
        )}
      </div>
    );
  }

  if (entry.kind === "plan_update") {
    return (
      <div
        data-testid="subagent-trace-entry"
        data-trace-kind="plan_update"
        className="flex items-start gap-2 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-sm text-muted-foreground"
      >
        <ListTodo className="mt-0.5 size-3.5 shrink-0 text-subtle-foreground" />
        <div className="min-w-0 flex-1 whitespace-pre-wrap break-words">
          {entry.text ?? entry.title ?? t("thread.planUpdateRowLabel")}
        </div>
      </div>
    );
  }

  return (
    <StatusAlert
      tone="destructive"
      density="compact"
      data-testid="subagent-trace-entry"
      icon={<AlertCircle />}
      title={entry.title ?? t("subagents.failureLabel")}
      description={entry.error ?? entry.text ?? undefined}
    />
  );
}

export interface SubagentDetailPaneContentProps {
  item: SubagentSummaryRowItem;
  canCancel?: boolean;
  cancelling?: boolean;
  onCancel?: () => void;
}

// Pure presentational read-only subagent detail view testable without projection store wiring.
export function SubagentDetailPaneContent({
  item,
  canCancel = false,
  cancelling = false,
  onCancel,
}: SubagentDetailPaneContentProps) {
  const { t } = useTranslation();
  const isActive = isSubagentActiveStatus(item.status);
  const statusLabel = t(SUBAGENT_STATUS_LABEL_KEYS[item.status]);
  const showStop = isActive && item.canCancel && Boolean(canCancel && onCancel);

  return (
    <div
      data-testid="subagent-detail-pane"
      data-subagent-id={item.subagentId}
      data-detailed-stream={item.hasDetailedStream ? "true" : "false"}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border-subtle bg-panel px-4 py-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <SubagentStatusAvatar status={item.status} className="mt-0.5" />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-semibold text-foreground">
                {item.name}
              </span>
              {item.role && (
                <StatusBadge tone="neutral">{item.role}</StatusBadge>
              )}
              <StatusBadge
                tone={
                  item.status === "failed"
                    ? "destructive"
                    : item.status === "completed"
                      ? "success"
                      : isActive
                        ? "info"
                        : "neutral"
                }
              >
                {statusLabel}
              </StatusBadge>
              <StatusBadge tone="neutral">
                {t("subagents.detailReadOnlyBadge")}
              </StatusBadge>
            </div>
            {item.taskTitle && (
              <p className="m-0 text-sm text-muted-foreground break-words">
                {item.taskTitle}
              </p>
            )}
          </div>
        </div>

        {showStop && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="subagent-detail-stop-button"
            aria-label={t("subagents.stopActionAria", { name: item.name })}
            disabled={cancelling}
            onClick={onCancel}
            className="shrink-0 gap-1 text-muted-foreground hover:text-destructive"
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

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
        {item.promptPreview && (
          <section className="flex flex-col gap-1 rounded-xl border border-border-subtle bg-surface px-3 py-2.5">
            <span className="text-xs font-medium text-muted-foreground">
              {t("subagents.promptLabel")}
            </span>
            <p className="m-0 text-sm whitespace-pre-wrap break-words text-foreground">
              {item.promptPreview}
            </p>
          </section>
        )}

        {item.error && (
          <StatusAlert
            tone="destructive"
            density="compact"
            data-testid="subagent-detail-error"
            icon={<AlertCircle />}
            title={t("subagents.failureLabel")}
            description={item.error}
          />
        )}

        {!item.hasDetailedStream && item.traceItems.length === 0 ? (
          <div className="flex flex-col gap-2">
            <StatusAlert
              tone="neutral"
              density="compact"
              data-testid="subagent-summary-only-notice"
              icon={<Info className="text-info" />}
              description={t("subagents.detailSummaryOnlyNotice")}
            />
            {item.summary && (
              <div className="rounded-xl border border-border-subtle bg-surface px-3 py-2.5 text-sm whitespace-pre-wrap break-words text-muted-foreground">
                {item.summary}
              </div>
            )}
          </div>
        ) : (
          <section className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {t("subagents.detailTraceSectionTitle")}
              </span>
              {item.summary && isActive && (
                <span className="truncate text-xs text-subtle-foreground pamu-shimmer-text">
                  {item.summary}
                </span>
              )}
            </div>

            {item.traceOmittedCount > 0 && (
              <StatusAlert
                tone="neutral"
                density="compact"
                data-testid="subagent-trace-omitted-notice"
                icon={<Info className="text-muted-foreground" />}
                description={t("subagents.detailTraceOmittedNotice", {
                  count: item.traceOmittedCount,
                })}
              />
            )}

            {item.traceItems.length === 0 ? (
              <p className="m-0 py-4 text-center text-sm text-subtle-foreground">
                {t("subagents.detailEmptyTraceHint")}
              </p>
            ) : (
              <div className="flex flex-col gap-2.5">
                {item.traceItems.map((entry) => (
                  <SubagentTraceEntryCard
                    key={entry.itemId}
                    entry={entry}
                    streaming={isActive}
                  />
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

// Connected read-only subagent detail pane subscribed to the active thread projection.
export function SubagentDetailPane({ tab }: { tab: SubagentSidePaneTab }) {
  const { t } = useTranslation();
  const projection = useThreadProjection(tab.threadId);
  const [cancelling, setCancelling] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const item = findSubagentSummaryInSnapshot(projection?.snapshot, tab);
  if (!item) {
    return (
      <EmptyState
        compact
        data-testid="subagent-detail-unavailable"
        title={t("subagents.detailUnavailableTitle")}
        description={t("subagents.detailUnavailableDescription")}
        className="min-h-0 flex-1"
      />
    );
  }

  const canCancel = Boolean(
    projection?.snapshot?.capabilities?.subagentCancel && item.canCancel,
  );

  const handleCancel = () => {
    if (cancelling) return;
    setCancelling(true);
    void cancelSubagent({
      threadId: tab.threadId,
      nativeSubagentId: item.nativeSubagentId,
    })
      .catch((error) => {
        appToast.errorFromUnknown(error, "errors.cancelSubagentFailed");
      })
      .finally(() => {
        if (mountedRef.current) {
          setCancelling(false);
        }
      });
  };

  return (
    <SubagentDetailPaneContent
      item={item}
      canCancel={canCancel}
      cancelling={cancelling}
      onCancel={handleCancel}
    />
  );
}
