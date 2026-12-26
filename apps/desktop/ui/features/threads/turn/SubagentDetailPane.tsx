/**
 * Read-only subagent detail pane rendered inside a dynamic side-pane tab.
 * Projects live and persisted `TurnItem::SubagentSummary` fields directly from `useThreadProjection`
 * with a full-width collapsible prompt card, bounded trace rendering, inline review comment cards,
 * honest summary fallback, and optional Stop action.
 */

import type { SubagentTraceEntry } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  Brain,
  ChevronDown,
  ChevronRight,
  CircleStop,
  Info,
  ListTodo,
  Wrench,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cancelSubagent } from "@/agent/client";
import { useThreadProjection } from "@/agent/projection";
import { Button, Pressable } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { MarkdownContent } from "@/components/markdown";
import { Collapsible, SmoothCollapsibleContent } from "@/components/motion";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { AssistantCodeCommentCards } from "@/features/threads/code-comments";
import {
  buildCodeReviewCommentTargets,
  type CodeReviewCommentTarget,
  projectAssistantCodeComments,
} from "@/lib/code-comments";
import { appToast, type SubagentSidePaneTab } from "@/state";
import {
  findSubagentSummaryInSnapshot,
  isSubagentActiveStatus,
  SUBAGENT_STATUS_LABEL_KEYS,
  SubagentStatusAvatar,
  type SubagentSummaryRowItem,
} from "./SubagentSummaryRow";
import { ToolKindIcon, ToolProgressBar } from "./ToolCallRow";

const PROMPT_COLLAPSE_THRESHOLD_PX = 108;
const PROMPT_COLLAPSED_HEIGHT_PX = 100;

// Formats live elapsed duration for the active subagent footer.
function formatElapsedSecondsLabel(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  return `${mins}m ${String(rem).padStart(2, "0")}s`;
}

// Full-width recessed delegated task prompt card with bottom fade and chevron toggle.
function SubagentPromptCard({ prompt }: { prompt: string }) {
  const { t } = useTranslation();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [collapsible, setCollapsible] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const node = contentRef.current;
    if (!node || prompt.length === 0) {
      setCollapsible(false);
      return;
    }
    const measure = () => {
      setCollapsible(node.scrollHeight > PROMPT_COLLAPSE_THRESHOLD_PX);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [prompt]);

  const collapsed = collapsible && !expanded;

  return (
    <div
      data-testid="subagent-prompt-card"
      className="relative w-full rounded-xl border border-border bg-surface px-4 py-3 text-base leading-[1.6] text-foreground"
    >
      <div
        ref={contentRef}
        style={
          collapsed
            ? { maxHeight: `${PROMPT_COLLAPSED_HEIGHT_PX}px` }
            : undefined
        }
        className={cn(
          "whitespace-pre-wrap break-words transition-[max-height] duration-200 ease-out motion-reduce:transition-none",
          collapsed && "overflow-hidden pamu-user-bubble-collapsed-mask",
        )}
      >
        {prompt}
      </div>
      {collapsible && (
        <div
          className={cn("flex justify-center", collapsed ? "mt-0.5" : "mt-1.5")}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-expanded={expanded}
            aria-label={
              expanded
                ? t("thread.collapseUserMessage")
                : t("thread.expandUserMessage")
            }
            onClick={() => setExpanded((prev) => !prev)}
            className="size-6 rounded-full text-muted-foreground hover:bg-hover hover:text-foreground"
          >
            <ChevronDown
              className={cn(
                "size-3.5 transition-transform duration-200 motion-reduce:transition-none",
                expanded && "rotate-180",
              )}
            />
          </Button>
        </div>
      )}
    </div>
  );
}

// Renders one bounded read-only subagent trace entry using compact timeline disclosures and Markdown.
function SubagentTraceEntryCard({
  entry,
  parentActive,
}: {
  entry: SubagentTraceEntry;
  parentActive: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(() => Boolean(entry.error));

  if (entry.kind === "assistant_text") {
    const visibleText = entry.text
      ? projectAssistantCodeComments(entry.text, {
          streaming: parentActive && !entry.completed,
        }).visibleText
      : "";
    if (!visibleText.trim() && !entry.truncated) return null;
    return (
      <div
        data-testid="subagent-trace-entry"
        data-trace-kind="assistant_text"
        className="flex flex-col gap-1"
      >
        {visibleText.trim() && (
          <MarkdownContent
            content={visibleText}
            streaming={parentActive && !entry.completed}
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
    const previewLine = entry.text
      ?.split(/\r?\n/)
      .find((l) => l.trim())
      ?.trim();
    const reasoningActive = parentActive && !entry.completed;
    return (
      <Collapsible
        open={open}
        onOpenChange={setOpen}
        data-testid="subagent-trace-entry"
        data-trace-kind="reasoning"
        className="flex flex-col gap-1"
      >
        <Pressable
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className="group/trace inline-flex w-fit max-w-full cursor-pointer items-center gap-2 rounded-md py-0.5 text-left text-base text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Brain className="size-4 shrink-0 text-subtle-foreground transition-colors group-hover/trace:text-foreground" />
          <span
            className={cn("shrink-0", reasoningActive && "pamu-shimmer-text")}
          >
            {reasoningActive
              ? t("thread.reasoningRunning")
              : (entry.title ?? t("thread.reasoningLabel"))}
          </span>
          {!open && previewLine && (
            <span className="min-w-0 truncate text-subtle-foreground [mask-image:linear-gradient(to_right,black_80%,transparent)]">
              {previewLine}
            </span>
          )}
          <ChevronRight
            className={cn(
              "size-3.5 shrink-0 text-subtle-foreground transition-[opacity,transform]",
              open
                ? "rotate-90 opacity-100"
                : "opacity-0 group-hover/trace:opacity-100 group-focus-visible/trace:opacity-100",
            )}
          />
        </Pressable>
        {entry.text && (
          <SmoothCollapsibleContent>
            <div className="ml-2 border-l border-border py-0.5 pl-3.5 text-base leading-relaxed whitespace-pre-wrap break-words text-subtle-foreground">
              {entry.text}
            </div>
          </SmoothCollapsibleContent>
        )}
      </Collapsible>
    );
  }

  if (entry.kind === "tool_call") {
    const running =
      parentActive && entry.status === "running" && !entry.completed;
    const failed = entry.status === "failed";
    const hasDetails = Boolean(
      entry.inputPreview || entry.output || entry.error || entry.truncated,
    );
    return (
      <Collapsible
        open={open}
        onOpenChange={setOpen}
        data-testid="subagent-trace-entry"
        data-trace-kind="tool_call"
        className="flex flex-col gap-1"
      >
        <div className="flex min-w-0 items-center gap-2">
          <Pressable
            type="button"
            disabled={!hasDetails}
            aria-expanded={hasDetails ? open : undefined}
            onClick={() => {
              if (hasDetails) setOpen((prev) => !prev);
            }}
            className={cn(
              "group/trace inline-flex min-w-0 max-w-full items-center gap-2 rounded-md py-0.5 text-left text-base text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              hasDetails
                ? "cursor-pointer hover:text-foreground"
                : "cursor-default",
            )}
          >
            {entry.toolKind ? (
              <ToolKindIcon
                kind={entry.toolKind}
                className={cn(
                  "size-4 text-subtle-foreground transition-colors group-hover/trace:text-foreground",
                  failed &&
                    "text-destructive-surface-foreground group-hover/trace:text-destructive-surface-foreground",
                )}
              />
            ) : (
              <Wrench
                className={cn(
                  "size-4 shrink-0 text-subtle-foreground",
                  failed && "text-destructive-surface-foreground",
                )}
              />
            )}
            <span
              className={cn(
                "min-w-0 truncate",
                failed
                  ? "text-destructive-surface-foreground"
                  : "text-muted-foreground group-hover/trace:text-foreground",
                running && "pamu-shimmer-text",
              )}
            >
              {entry.title ?? entry.toolName ?? t("thread.toolKindOther")}
            </span>
            {failed && (
              <span className="shrink-0 text-sm text-destructive-surface-foreground">
                {t("thread.toolStatusFailed")}
              </span>
            )}
            {hasDetails && (
              <ChevronRight
                className={cn(
                  "size-3.5 shrink-0 text-subtle-foreground transition-[opacity,transform]",
                  open
                    ? "rotate-90 opacity-100"
                    : "opacity-0 group-hover/trace:opacity-100 group-focus-visible/trace:opacity-100",
                )}
              />
            )}
          </Pressable>
          {running && <ToolProgressBar testId="subagent-trace-tool-progress" />}
        </div>
        {hasDetails && (
          <SmoothCollapsibleContent>
            <div className="ml-2 flex flex-col gap-1.5 border-l border-border pl-4">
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
                <div className="rounded-lg border border-destructive/30 bg-destructive-surface px-2.5 py-1.5 text-sm whitespace-pre-wrap break-words text-destructive-surface-foreground">
                  {entry.error}
                </div>
              )}
              {entry.truncated && (
                <span className="text-xs text-subtle-foreground">
                  {t("subagents.detailTruncatedNotice")}
                </span>
              )}
            </div>
          </SmoothCollapsibleContent>
        )}
      </Collapsible>
    );
  }

  if (entry.kind === "plan_update") {
    return (
      <div
        data-testid="subagent-trace-entry"
        data-trace-kind="plan_update"
        className="flex items-start gap-2 py-0.5 text-base text-muted-foreground"
      >
        <ListTodo className="mt-1 size-4 shrink-0 text-subtle-foreground" />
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
      data-trace-kind="error"
      icon={<AlertCircle />}
      title={entry.title ?? t("subagents.failureLabel")}
      description={entry.error ?? entry.text ?? undefined}
    />
  );
}

// Active elapsed footer ticking once per second while a subagent runs.
function SubagentActiveFooter({
  startedAt,
  summary,
  statusLabel,
}: {
  startedAt: number;
  summary: string | null;
  statusLabel: string;
}) {
  const [elapsedSec, setElapsedSec] = useState(() =>
    Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
  );
  useEffect(() => {
    const id = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);

  const stepText =
    summary && summary.trim() !== "Agent" && summary.trim() !== "Task"
      ? summary
      : statusLabel;

  return (
    <div className="flex items-center gap-2 py-1 text-base text-subtle-foreground">
      <AppSpinner className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate pamu-shimmer-text pamu-shimmer-text-subtle">
        {stepText}
      </span>
      <span className="shrink-0 font-mono text-sm tabular-nums text-subtle-foreground">
        {formatElapsedSecondsLabel(elapsedSec)}
      </span>
    </div>
  );
}

export interface SubagentDetailPaneContentProps {
  item: SubagentSummaryRowItem;
  executionPath?: string | null;
  canCancel?: boolean;
  cancelling?: boolean;
  onCancel?: () => void;
  onOpenCodeComment?: (comment: CodeReviewCommentTarget) => void;
}

// Pure presentational read-only subagent detail view testable without projection store wiring.
export function SubagentDetailPaneContent({
  item,
  executionPath = null,
  canCancel = false,
  cancelling = false,
  onCancel,
  onOpenCodeComment,
}: SubagentDetailPaneContentProps) {
  const { t } = useTranslation();
  const isActive = isSubagentActiveStatus(item.status);
  const statusLabel = t(SUBAGENT_STATUS_LABEL_KEYS[item.status]);
  const showStop = isActive && item.canCancel && Boolean(canCancel && onCancel);
  const hasAssistantTextTrace = item.traceItems.some(
    (entry) => entry.kind === "assistant_text" && Boolean(entry.text?.trim()),
  );
  const commentCards = useMemo(() => {
    const texts = item.traceItems
      .filter((entry) => entry.kind === "assistant_text" && entry.text)
      .map((entry) => entry.text ?? "");
    if (!hasAssistantTextTrace && item.summary) texts.push(item.summary);
    return buildCodeReviewCommentTargets(texts, executionPath);
  }, [executionPath, hasAssistantTextTrace, item.summary, item.traceItems]);
  const showFallbackSummary = Boolean(
    item.summary &&
      !hasAssistantTextTrace &&
      item.summary.trim() !== "Agent" &&
      item.summary.trim() !== "Task" &&
      item.summary.trim() !== (item.taskTitle ?? "").trim(),
  );

  return (
    <div
      data-testid="subagent-detail-pane"
      data-subagent-id={item.subagentId}
      data-detailed-stream={item.hasDetailedStream ? "true" : "false"}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/50 bg-background px-5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <SubagentStatusAvatar
            name={item.role || item.name}
            status={item.status}
          />
          <span className="truncate text-base font-medium text-foreground">
            {item.taskTitle || item.name}
          </span>
          {item.taskTitle && item.name && item.taskTitle !== item.name && (
            <span className="max-w-32 shrink-0 truncate text-sm text-subtle-foreground">
              {item.name}
            </span>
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
            shape="pill"
            className="border-transparent"
          >
            {statusLabel}
          </StatusBadge>
        </div>

        {showStop && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="subagent-detail-stop-button"
            aria-label={t("subagents.stopActionAria", { name: item.name })}
            disabled={cancelling}
            onClick={onCancel}
            className="h-7 shrink-0 gap-1 px-2 text-base text-muted-foreground hover:text-destructive-surface-foreground"
          >
            {cancelling ? (
              <AppSpinner className="size-3.5" />
            ) : (
              <CircleStop className="size-3.5" />
            )}
            <span>
              {cancelling
                ? t("subagents.stoppingStatus")
                : t("subagents.stopAction")}
            </span>
          </Button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 [scrollbar-gutter:stable]">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
          {item.promptPreview && (
            <SubagentPromptCard prompt={item.promptPreview} />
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
            <div className="flex flex-col gap-2.5">
              <StatusAlert
                tone="neutral"
                density="compact"
                data-testid="subagent-summary-only-notice"
                icon={<Info className="text-info-surface-foreground" />}
                description={t("subagents.detailSummaryOnlyNotice")}
              />
              {item.summary && (
                <div className="rounded-xl border border-border-subtle bg-surface px-3.5 py-2.5 text-base whitespace-pre-wrap break-words text-muted-foreground">
                  {item.summary}
                </div>
              )}
            </div>
          ) : (
            <section className="flex flex-col gap-2.5">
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

              {item.traceItems.length === 0 && !showFallbackSummary ? (
                <p className="m-0 py-4 text-center text-base text-subtle-foreground">
                  {t("subagents.detailEmptyTraceHint")}
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {item.traceItems.map((entry) => (
                    <SubagentTraceEntryCard
                      key={entry.itemId}
                      entry={entry}
                      parentActive={isActive}
                    />
                  ))}
                  {showFallbackSummary && item.summary && (
                    <MarkdownContent
                      content={
                        projectAssistantCodeComments(item.summary, {
                          streaming: isActive,
                        }).visibleText
                      }
                      streaming={isActive}
                    />
                  )}
                </div>
              )}
            </section>
          )}

          {commentCards.length > 0 && (
            <AssistantCodeCommentCards
              cards={commentCards}
              onOpenComment={onOpenCodeComment}
            />
          )}

          {isActive && (
            <SubagentActiveFooter
              startedAt={item.startedAt}
              summary={item.summary}
              statusLabel={statusLabel}
            />
          )}
        </div>
      </div>
    </div>
  );
}

// Connected read-only subagent detail pane subscribed to the active thread projection.
export function SubagentDetailPane({
  tab,
  executionPath = null,
  onOpenCodeComment,
}: {
  tab: SubagentSidePaneTab;
  executionPath?: string | null;
  onOpenCodeComment?: (comment: CodeReviewCommentTarget) => void;
}) {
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
      executionPath={executionPath}
      canCancel={canCancel}
      cancelling={cancelling}
      onCancel={handleCancel}
      onOpenCodeComment={onOpenCodeComment}
    />
  );
}
