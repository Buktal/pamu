/**
 * Renders two-level collapsible turn work items: individual reasoning/plan/tool rows,
 * consecutive activity groups with left guide rail and fade mask, and completed-turn "Worked for Xs >" folds.
 */

import type { ToolKind } from "@pamu/contracts";
import { cn } from "cn";
import type { TFunction } from "i18next";
import {
  AlertTriangle,
  Brain,
  ChevronRight,
  ListTodo,
  RefreshCw,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { MarkdownContent } from "@/components/markdown";
import {
  Collapsible,
  ScrollFadeViewport,
  SmoothCollapsibleContent,
} from "@/components/motion";
import { ForkNoticeDivider } from "@/features/threads/fork";
import { HandoffDivider } from "@/features/threads/provider-switch";
import { useThreadDisclosure } from "@/features/threads/threadViewMemory";
import {
  resolveSearchTargetHighlight,
  type TimelineSearchMatch,
} from "@/features/threads/timeline/timelineModel";
import type { TranslationKey } from "@/i18n";
import { CompactionDivider } from "./CompactionDivider";
import {
  type SubagentRowControls,
  SubagentSummaryRow,
} from "./SubagentSummaryRow";
import {
  TOOL_KIND_LABEL_KEYS,
  ToolCallRow,
  ToolKindIcon,
  ToolProgressBar,
} from "./ToolCallRow";
import {
  type CompletedWorkFold,
  deriveToolDisplaySummary,
  firstNonEmptyLine,
  formatWorkDurationParts,
  type PlanUpdateTurnItem,
  type ReasoningTurnItem,
  reasoningDisclosureKey,
  resolveReasoningDetailOverlay,
  type TurnContentSegment,
  type WorkItemSummary,
  type WorkTurnItem,
} from "./turnWorkModel";
import { useLazyTurnItemDetail } from "./useLazyTurnItemDetail";

/** Ordered ToolKind display priority and summary i18n keys for settled activity groups. */
const ACTIVITY_GROUP_KIND_ENTRIES: readonly (readonly [
  ToolKind,
  TranslationKey,
])[] = [
  ["command", "thread.toolGroupCommands"],
  ["file_change", "thread.toolGroupFileChanges"],
  ["file_read", "thread.toolGroupFileReads"],
  ["search", "thread.toolGroupSearches"],
  ["web", "thread.toolGroupWeb"],
  ["mcp", "thread.toolGroupMcp"],
  ["other", "thread.toolGroupOther"],
];

// Formats a completed activity group's aggregated tool/reasoning counts into concise localized prose.
function formatActivityGroupSummary(
  summary: WorkItemSummary,
  t: TFunction,
): string {
  const parts: string[] = [];
  for (const [kind, key] of ACTIVITY_GROUP_KIND_ENTRIES) {
    const count = summary.counts[kind];
    if (count > 0) {
      parts.push(t(key, { count }));
    }
  }
  if (summary.reasoningCount > 0 && parts.length < 2) {
    parts.push(
      t("thread.toolGroupReasoning", { count: summary.reasoningCount }),
    );
  }
  if (summary.planUpdateCount > 0 && parts.length === 0) {
    parts.push(
      t("thread.toolGroupPlanUpdates", { count: summary.planUpdateCount }),
    );
  }
  return (
    parts.join(" · ") ||
    t("thread.toolGroupOther", { count: summary.totalCount })
  );
}

// Extracts a compact single-line preview for the currently active item inside a running activity group.
function formatLiveWorkTicker(item: WorkTurnItem | null, t: TFunction): string {
  if (!item) return t("thread.toolGroupRunningFallback");
  if (item.kind === "tool_call") {
    return `${t(TOOL_KIND_LABEL_KEYS[item.toolKind])} · ${deriveToolDisplaySummary(item)}`;
  }
  if (item.kind === "reasoning") {
    const firstLine = firstNonEmptyLine(item.text);
    return firstLine
      ? `${t("thread.reasoningRunning")} · ${firstLine}`
      : t("thread.reasoningRunning");
  }
  const completed = item.steps.filter((s) => s.status === "completed").length;
  return `${t("thread.planUpdateRowLabel")} · ${t("thread.planUpdateRowSummary", { completed, total: item.steps.length })}`;
}

interface ReasoningRowProps {
  threadId: string;
  turnId: string;
  item: ReasoningTurnItem;
}

// Renders one compact expandable reasoning row with on-demand historical detail loading and truncation notice.
export function ReasoningRow({ threadId, turnId, item }: ReasoningRowProps) {
  const { t } = useTranslation();
  const [expanded, toggleExpanded] = useThreadDisclosure(
    threadId,
    reasoningDisclosureKey(turnId, item.id),
  );
  const { entry: detailEntry, retry: handleRetryDetail } =
    useLazyTurnItemDetail(
      threadId,
      turnId,
      item.id,
      item.hasMoreDetail,
      expanded,
    );
  const isRunning = item.completedAt === null;

  const { text: effectiveText, truncated: effectiveTruncated } =
    resolveReasoningDetailOverlay(item, detailEntry);
  const nonEmptyLines = isRunning
    ? effectiveText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    : [];
  const previewLine = isRunning
    ? (nonEmptyLines[nonEmptyLines.length - 1] ?? "")
    : (firstNonEmptyLine(effectiveText) ?? "");
  const previewScrollRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!isRunning || previewLine.length === 0 || !previewScrollRef.current) {
      return;
    }
    previewScrollRef.current.scrollLeft = previewScrollRef.current.scrollWidth;
  }, [isRunning, previewLine]);

  return (
    <Collapsible
      open={expanded}
      onOpenChange={(nextOpen) => {
        if (nextOpen !== expanded) toggleExpanded();
      }}
      data-testid="reasoning-row"
      className="flex flex-col gap-1.5"
    >
      <Pressable
        type="button"
        aria-expanded={expanded}
        onClick={toggleExpanded}
        className="group/reasoning inline-flex w-fit max-w-full cursor-pointer items-center gap-2 text-left text-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Brain className="size-4 shrink-0 text-muted-foreground transition-colors group-hover/reasoning:text-foreground" />
        <span
          className={cn(
            "shrink-0 text-muted-foreground transition-colors group-hover/reasoning:text-foreground",
            isRunning && "pamu-shimmer-text pamu-shimmer-text-subtle",
          )}
        >
          {isRunning
            ? t("thread.reasoningRunning")
            : t("thread.reasoningLabel")}
        </span>
        {previewLine && (
          <span
            ref={previewScrollRef}
            className="pamu-scrollbar-hidden min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-subtle-foreground"
          >
            {previewLine}
          </span>
        )}
        <ChevronRight
          className={cn(
            "size-4 shrink-0 text-subtle-foreground transition-[opacity,transform]",
            expanded
              ? "rotate-90 opacity-100 text-muted-foreground"
              : "opacity-0 group-hover/reasoning:opacity-100 group-focus-visible/reasoning:opacity-100",
          )}
        />
      </Pressable>

      <SmoothCollapsibleContent>
        <div className="ml-5 flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface px-3 py-2">
          {detailEntry?.status === "loading" && (
            <span className="text-xs text-muted-foreground">
              {t("thread.toolDetailLoading")}
            </span>
          )}
          {detailEntry?.status === "error" && (
            <div className="flex items-center justify-between gap-2 text-xs text-destructive-surface-foreground">
              <span>
                {detailEntry.error || t("thread.toolDetailLoadFailed")}
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={handleRetryDetail}
                className="shrink-0 gap-1"
              >
                <RefreshCw />
                <span>{t("thread.toolDetailRetry")}</span>
              </Button>
            </div>
          )}
          {effectiveTruncated && (
            <div className="flex items-center gap-1.5 rounded-md bg-warning-surface px-2 py-1 text-xs text-warning-surface-foreground">
              <AlertTriangle className="size-3 shrink-0 text-warning-surface-foreground" />
              <span>{t("thread.toolStructuredTruncatedNotice")}</span>
            </div>
          )}
          <div className="max-h-56 overflow-y-auto text-base leading-relaxed whitespace-pre-wrap break-words text-muted-foreground [scrollbar-gutter:stable]">
            {effectiveText || t("thread.toolEmptyDetail")}
          </div>
        </div>
      </SmoothCollapsibleContent>
    </Collapsible>
  );
}

// Renders one compact work-history row for a plan_update item folded inside turn history.
function PlanUpdateWorkRow({ item }: { item: PlanUpdateTurnItem }) {
  const { t } = useTranslation();
  const completed = item.steps.filter((s) => s.status === "completed").length;
  return (
    <div
      data-testid="plan-update-work-row"
      className="flex min-w-0 items-center gap-2 px-1 py-0.5 text-sm text-subtle-foreground"
    >
      <ListTodo className="size-3.5 shrink-0" />
      <span className="shrink-0 text-muted-foreground">
        {t("thread.planUpdateRowLabel")}
      </span>
      <span className="min-w-0 truncate font-mono text-xs tabular-nums">
        {t("thread.planUpdateRowSummary", {
          completed,
          total: item.steps.length,
        })}
      </span>
    </div>
  );
}

// Renders a single work item (tool_call, reasoning, or plan_update) inside an activity group or segment list.
function WorkItemRow({
  threadId,
  turnId,
  item,
  matches,
  activeMatchIndex,
}: {
  threadId: string;
  turnId: string;
  item: WorkTurnItem;
  matches?: readonly TimelineSearchMatch[];
  activeMatchIndex?: number;
}) {
  if (item.kind === "tool_call") {
    return (
      <ToolCallRow
        threadId={threadId}
        turnId={turnId}
        item={item}
        searchHighlight={resolveSearchTargetHighlight(
          matches,
          activeMatchIndex,
          item.id,
        )}
      />
    );
  }
  if (item.kind === "reasoning") {
    return <ReasoningRow threadId={threadId} turnId={turnId} item={item} />;
  }
  return <PlanUpdateWorkRow item={item} />;
}

interface ActivityGroupRowProps {
  threadId: string;
  turnId: string;
  segment: Extract<TurnContentSegment, { kind: "activity_group" }>;
  matches?: readonly TimelineSearchMatch[];
  activeMatchIndex?: number;
}

// Renders Level-1 consecutive activity groups with running ticker or settled stats and a left guide-rail list.
function ActivityGroupRow({
  threadId,
  turnId,
  segment,
  matches,
  activeMatchIndex,
}: ActivityGroupRowProps) {
  const { t } = useTranslation();
  const [expanded, toggleExpanded] = useThreadDisclosure(threadId, segment.id);

  const label = segment.isRunning
    ? formatLiveWorkTicker(segment.latestActiveItem, t)
    : formatActivityGroupSummary(segment.summary, t);

  const leadingIcon =
    segment.latestActiveItem?.kind === "tool_call" ? (
      <ToolKindIcon
        kind={segment.latestActiveItem.toolKind}
        className="text-subtle-foreground transition-colors group-hover/activity:text-foreground"
      />
    ) : segment.latestActiveItem?.kind === "reasoning" ? (
      <Brain className="size-4 shrink-0 text-subtle-foreground transition-colors group-hover/activity:text-foreground" />
    ) : (
      <ListTodo className="size-4 shrink-0 text-subtle-foreground transition-colors group-hover/activity:text-foreground" />
    );

  return (
    <Collapsible
      open={expanded}
      onOpenChange={(nextOpen) => {
        if (nextOpen !== expanded) toggleExpanded();
      }}
      data-testid="activity-group"
      data-disclosure-key={segment.id}
      className="flex flex-col gap-1.5"
    >
      <Pressable
        type="button"
        aria-expanded={expanded}
        aria-label={t("thread.toolGroupToggle", {
          count: segment.items.length,
        })}
        onClick={toggleExpanded}
        className="group/activity inline-flex w-fit max-w-full cursor-pointer items-center gap-2 text-left text-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {leadingIcon}
        <span
          className={cn(
            "min-w-0 truncate text-muted-foreground transition-colors group-hover/activity:text-foreground",
            segment.isRunning && "pamu-shimmer-text pamu-shimmer-text-subtle",
          )}
        >
          {label}
        </span>
        {segment.isRunning && !expanded && (
          <ToolProgressBar testId="activity-group-progress" />
        )}
        <ChevronRight
          className={cn(
            "size-4 shrink-0 text-subtle-foreground transition-transform",
            expanded && "rotate-90 text-muted-foreground",
          )}
        />
      </Pressable>

      <SmoothCollapsibleContent>
        <div
          data-testid="activity-group-list"
          className="relative ml-2 pl-4 before:absolute before:inset-y-0 before:left-0 before:border-l before:border-border"
        >
          <ScrollFadeViewport className="flex max-h-72 flex-col gap-2 py-1">
            {segment.items.map((item) => (
              <WorkItemRow
                key={item.id}
                threadId={threadId}
                turnId={turnId}
                item={item}
                matches={matches}
                activeMatchIndex={activeMatchIndex}
              />
            ))}
          </ScrollFadeViewport>
        </div>
      </SmoothCollapsibleContent>
    </Collapsible>
  );
}

interface TurnSegmentsListProps {
  threadId: string;
  turnId: string;
  segments: readonly TurnContentSegment[];
  streaming: boolean;
  matches?: readonly TimelineSearchMatch[];
  activeMatchIndex?: number;
  cancellingCompaction?: boolean;
  onCancelCompaction?: () => void;
  subagentControls?: SubagentRowControls;
  onJumpToParentThread?: (
    sourceThreadId: string,
    sourceTurnId: string | null,
  ) => void;
}

// Renders an ordered sequence of assistant prose, single work rows, compaction/fork dividers, and activity groups.
export function TurnSegmentsList({
  threadId,
  turnId,
  segments,
  streaming,
  matches,
  activeMatchIndex,
  cancellingCompaction = false,
  onCancelCompaction,
  subagentControls,
  onJumpToParentThread,
}: TurnSegmentsListProps) {
  return (
    <div className="flex flex-col gap-2">
      {segments.map((segment, index) => {
        if (segment.kind === "assistant_text") {
          const isLastSegment = index === segments.length - 1;
          return (
            <div key={segment.id} data-search-target-id={segment.id}>
              <MarkdownContent
                content={segment.text}
                streaming={streaming && isLastSegment}
              />
            </div>
          );
        }
        if (segment.kind === "activity_group") {
          return (
            <ActivityGroupRow
              key={segment.id}
              threadId={threadId}
              turnId={turnId}
              segment={segment}
              matches={matches}
              activeMatchIndex={activeMatchIndex}
            />
          );
        }
        if (segment.kind === "tool_call") {
          return (
            <ToolCallRow
              key={segment.id}
              threadId={threadId}
              turnId={turnId}
              item={segment.item}
              searchHighlight={resolveSearchTargetHighlight(
                matches,
                activeMatchIndex,
                segment.item.id,
              )}
            />
          );
        }
        if (segment.kind === "reasoning") {
          return (
            <ReasoningRow
              key={segment.id}
              threadId={threadId}
              turnId={turnId}
              item={segment.item}
            />
          );
        }
        if (segment.kind === "compaction") {
          return (
            <CompactionDivider
              key={segment.id}
              threadId={threadId}
              turnId={turnId}
              item={segment.item}
              cancelling={cancellingCompaction}
              onCancel={onCancelCompaction}
            />
          );
        }
        if (segment.kind === "handoff") {
          return (
            <HandoffDivider
              key={segment.id}
              threadId={threadId}
              item={segment.item}
            />
          );
        }
        if (segment.kind === "fork_notice") {
          return (
            <ForkNoticeDivider
              key={segment.id}
              item={segment.item}
              onJumpToParent={onJumpToParentThread}
            />
          );
        }
        if (segment.kind === "subagent_summary") {
          const nativeId = segment.item.nativeSubagentId;
          return (
            <SubagentSummaryRow
              key={segment.id}
              threadId={threadId}
              turnId={turnId}
              item={segment.item}
              canCancel={subagentControls?.canCancel}
              cancelling={subagentControls?.cancellingIds.has(nativeId)}
              onCancel={
                subagentControls
                  ? () => subagentControls.onCancel(nativeId)
                  : undefined
              }
            />
          );
        }
        return <PlanUpdateWorkRow key={segment.id} item={segment.item} />;
      })}
    </div>
  );
}

interface CompletedWorkFoldRowProps {
  threadId: string;
  turnId: string;
  startedAt: number;
  completedAt: number | null;
  fold: CompletedWorkFold;
  matches?: readonly TimelineSearchMatch[];
  activeMatchIndex?: number;
  subagentControls?: SubagentRowControls;
}

// Renders Level-2 completed-turn "Worked for Xs >" disclosure row hiding pre-final intermediate work by default.
export function CompletedWorkFoldRow({
  threadId,
  turnId,
  startedAt,
  completedAt,
  fold,
  matches,
  activeMatchIndex,
  subagentControls,
}: CompletedWorkFoldRowProps) {
  const { t } = useTranslation();
  const [expanded, toggleExpanded] = useThreadDisclosure(threadId, fold.id);
  const { minutes, seconds } = formatWorkDurationParts(startedAt, completedAt);
  const durationLabel =
    minutes > 0
      ? t("thread.workedMinutesSeconds", { minutes, seconds })
      : t("thread.workedSeconds", { seconds });

  return (
    <Collapsible
      open={expanded}
      onOpenChange={(nextOpen) => {
        if (nextOpen !== expanded) toggleExpanded();
      }}
      data-testid="completed-work-fold"
      data-disclosure-key={fold.id}
      className="flex flex-col gap-1.5"
    >
      <div className="flex w-full items-center justify-between gap-2 border-b border-border/50 pb-2">
        <Pressable
          type="button"
          aria-expanded={expanded}
          aria-label={t("thread.workFoldToggle", { count: fold.workItemCount })}
          onClick={toggleExpanded}
          className="group/work-fold inline-flex max-w-full cursor-pointer items-center gap-2 text-left text-base text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="truncate">{durationLabel}</span>
          <ChevronRight
            className={cn(
              "size-4 shrink-0 text-subtle-foreground opacity-70 transition-transform group-hover/work-fold:text-foreground",
              expanded && "rotate-90",
            )}
          />
        </Pressable>
      </div>

      <SmoothCollapsibleContent>
        <div className="ml-1.5 border-l border-border-subtle pl-3">
          <TurnSegmentsList
            threadId={threadId}
            turnId={turnId}
            segments={fold.segments}
            streaming={false}
            matches={matches}
            activeMatchIndex={activeMatchIndex}
            subagentControls={subagentControls}
          />
        </div>
      </SmoothCollapsibleContent>
    </Collapsible>
  );
}
