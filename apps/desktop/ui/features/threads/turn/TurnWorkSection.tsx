/**
 * Renders two-level collapsible turn work items: individual reasoning/plan/tool rows,
 * consecutive activity groups with left guide rail and fade mask, and completed-turn "Worked for Xs >" folds.
 */

import type { ToolKind } from "@pamu/contracts";
import { cn } from "cn";
import type { TFunction } from "i18next";
import {
  ArrowRight,
  Brain,
  CheckCircle2,
  ChevronRight,
  Circle,
  ListTodo,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { MarkdownContent } from "@/components/markdown";
import {
  Collapsible,
  QueuedSummaryContent,
  ScrollFadeViewport,
  SmoothCollapsibleContent,
} from "@/components/motion";
import { ForkNoticeDivider } from "@/features/threads/fork";
import { HandoffDivider } from "@/features/threads/provider-switch";
import {
  type SubagentRowControls,
  SubagentSummaryRow,
} from "@/features/threads/subagents/SubagentSummaryRow";
import { useThreadDisclosure } from "@/features/threads/threadViewMemory";
import {
  resolveSearchTargetHighlight,
  type TimelineSearchMatch,
} from "@/features/threads/timeline/timelineModel";
import type { TranslationKey } from "@/i18n";
import { projectAssistantCodeComments } from "@/lib/code-comments";
import { CompactionDivider } from "./CompactionDivider";
import { PermissionRuleAuditRow } from "./PermissionRuleAuditRow";
import {
  TOOL_KIND_LABEL_KEYS,
  ToolCallRow,
  ToolDetailLoadState,
  ToolKindIcon,
  ToolProgressBar,
} from "./ToolCallRow";
import {
  type CompletedWorkFold,
  deriveToolDisplaySummary,
  firstNonEmptyLine,
  formatWorkDurationParts,
  type PlanUpdateTurnItem,
  planDisclosureKey,
  type ReasoningTurnItem,
  reasoningDisclosureKey,
  resolveReasoningDetailOverlay,
  resolveStreamingReasoningSummary,
  type TurnContentSegment,
  type WorkItemSummary,
  type WorkTurnItem,
} from "./turnWorkModel";
import { UserSteerRow } from "./UserSteerRow";
import { useLazyTurnItemDetail } from "./useLazyTurnItemDetail";
import { useStreamingAutoScroll } from "./useTurnWorkScroll";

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
  nested?: boolean;
}

// Renders one expandable reasoning row with a borderless left hairline and live rolling summary preview.
export function ReasoningRow({
  threadId,
  turnId,
  item,
  nested = false,
}: ReasoningRowProps) {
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

  const { text: effectiveText } = resolveReasoningDetailOverlay(
    item,
    detailEntry,
  );
  const streamingSummary = isRunning
    ? resolveStreamingReasoningSummary(effectiveText)
    : null;
  const previewLine = isRunning
    ? (streamingSummary?.text ?? "")
    : (firstNonEmptyLine(effectiveText) ?? "");
  const { scrollRef, handleScroll, handleWheel } = useStreamingAutoScroll(
    isRunning && expanded,
    effectiveText,
  );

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
        {!expanded && previewLine && (
          <span className="min-w-0 flex-1 overflow-hidden text-subtle-foreground">
            {isRunning ? (
              <QueuedSummaryContent
                enabled
                contentKey={`${item.id}:line:${streamingSummary?.lineKey ?? "0"}`}
                primaryText={
                  <span className="block truncate">{previewLine}</span>
                }
              />
            ) : (
              <span className="block truncate">{previewLine}</span>
            )}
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
        <div
          className={cn(
            "flex flex-col gap-1.5",
            nested ? "pl-0.5" : "ml-2 border-l border-border pl-3.5",
          )}
        >
          <ToolDetailLoadState
            detailEntry={detailEntry}
            onRetry={handleRetryDetail}
          />
          <ScrollFadeViewport
            ref={scrollRef}
            onScroll={handleScroll}
            onWheel={handleWheel}
            data-conversation-selectable={
              effectiveText.length > 0 ? "reasoning" : undefined
            }
            className="max-h-60 text-base leading-relaxed whitespace-pre-wrap wrap-break-word text-subtle-foreground"
          >
            {effectiveText || t("thread.toolEmptyDetail")}
          </ScrollFadeViewport>
        </div>
      </SmoothCollapsibleContent>
    </Collapsible>
  );
}

// Renders an expandable work-history row for a plan_update item showing active step and checklist.
function PlanUpdateWorkRow({
  threadId,
  turnId,
  item,
}: {
  threadId: string;
  turnId: string;
  item: PlanUpdateTurnItem;
}) {
  const { t } = useTranslation();
  const [expanded, toggleExpanded] = useThreadDisclosure(
    threadId,
    planDisclosureKey(turnId, item.id),
  );
  const completed = item.steps.filter((s) => s.status === "completed").length;
  const activeStep =
    item.steps.find((s) => s.status === "in_progress") ??
    item.steps.find((s) => s.status !== "completed") ??
    item.steps[item.steps.length - 1];

  return (
    <Collapsible
      open={expanded}
      onOpenChange={(nextOpen) => {
        if (nextOpen !== expanded) toggleExpanded();
      }}
      className="flex flex-col gap-1.5"
    >
      <Pressable
        type="button"
        data-testid="plan-update-work-row"
        aria-expanded={expanded}
        onClick={toggleExpanded}
        className="group/plan-row inline-flex w-fit max-w-full cursor-pointer items-center gap-2 py-0.5 text-left text-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ListTodo className="size-4 shrink-0 text-subtle-foreground transition-colors group-hover/plan-row:text-foreground" />
        <span className="shrink-0 text-muted-foreground transition-colors group-hover/plan-row:text-foreground">
          {t("thread.planUpdateRowLabel")}
        </span>
        {activeStep && (
          <span className="min-w-0 flex-1 truncate text-subtle-foreground">
            {activeStep.content}
          </span>
        )}
        <span className="shrink-0 font-mono text-sm tabular-nums text-subtle-foreground">
          {`${completed}/${item.steps.length}`}
        </span>
        <ChevronRight
          className={cn(
            "size-4 shrink-0 text-subtle-foreground transition-[opacity,transform]",
            expanded
              ? "rotate-90 opacity-100 text-muted-foreground"
              : "opacity-0 group-hover/plan-row:opacity-100 group-focus-visible/plan-row:opacity-100",
          )}
        />
      </Pressable>
      <SmoothCollapsibleContent>
        <ul className="m-0 flex list-none flex-col gap-1 rounded-xl bg-surface px-3 py-2">
          {item.steps.map((step) => (
            <li
              key={step.id}
              data-step-status={step.status}
              className="flex min-w-0 items-center gap-2 py-0.5 text-base"
            >
              {step.status === "completed" ? (
                <CheckCircle2 className="size-3.5 shrink-0 text-success" />
              ) : step.status === "in_progress" ? (
                <ArrowRight className="size-3.5 shrink-0 text-foreground" />
              ) : (
                <Circle className="size-3.5 shrink-0 text-subtle-foreground" />
              )}
              <span
                className={cn(
                  "min-w-0 wrap-break-word",
                  step.status === "completed"
                    ? "text-subtle-foreground line-through"
                    : step.status === "in_progress"
                      ? "text-foreground"
                      : "text-muted-foreground",
                )}
              >
                {step.content}
              </span>
            </li>
          ))}
        </ul>
      </SmoothCollapsibleContent>
    </Collapsible>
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
    return (
      <ReasoningRow threadId={threadId} turnId={turnId} item={item} nested />
    );
  }
  return <PlanUpdateWorkRow threadId={threadId} turnId={turnId} item={item} />;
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

  const dominantToolEntry = ACTIVITY_GROUP_KIND_ENTRIES.reduce<{
    kind: ToolKind;
    count: number;
  } | null>((best, [kind]) => {
    const count = segment.summary.counts[kind];
    if (count > 0 && (!best || count > best.count)) {
      return { kind, count };
    }
    return best;
  }, null);

  const leadingIcon = segment.isRunning ? (
    segment.latestActiveItem?.kind === "tool_call" ? (
      <ToolKindIcon
        kind={segment.latestActiveItem.toolKind}
        className="text-subtle-foreground transition-colors group-hover/activity:text-foreground"
      />
    ) : segment.latestActiveItem?.kind === "reasoning" ? (
      <Brain className="size-4 shrink-0 text-subtle-foreground transition-colors group-hover/activity:text-foreground" />
    ) : (
      <ListTodo className="size-4 shrink-0 text-subtle-foreground transition-colors group-hover/activity:text-foreground" />
    )
  ) : dominantToolEntry ? (
    <ToolKindIcon
      kind={dominantToolEntry.kind}
      className="text-subtle-foreground transition-colors group-hover/activity:text-foreground"
    />
  ) : segment.summary.reasoningCount > 0 ? (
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
        <QueuedSummaryContent
          enabled={segment.isRunning && !expanded}
          contentKey={
            segment.isRunning
              ? `${segment.id}:${segment.latestActiveItem?.id ?? "running"}`
              : `${segment.id}:settled`
          }
          primaryText={
            <span
              className={cn(
                "min-w-0 truncate text-muted-foreground transition-colors group-hover/activity:text-foreground",
                segment.isRunning &&
                  "pamu-shimmer-text pamu-shimmer-text-subtle",
              )}
            >
              {label}
            </span>
          }
        />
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
          const visibleText = projectAssistantCodeComments(segment.text, {
            streaming: streaming && isLastSegment,
          }).visibleText;
          if (!visibleText.trim()) return null;
          return (
            <div
              key={segment.id}
              data-search-target-id={segment.id}
              data-conversation-selectable="assistant"
            >
              <MarkdownContent
                content={visibleText}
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
        if (segment.kind === "permission_rule_audit") {
          return (
            <PermissionRuleAuditRow key={segment.id} item={segment.item} />
          );
        }
        if (segment.kind === "user_steer") {
          const steerMatches =
            matches && matches.length > 0
              ? matches.filter(
                  (m) =>
                    m.targetKind === "user_steer" &&
                    m.targetId === segment.item.id,
                )
              : undefined;
          return (
            <UserSteerRow
              key={segment.id}
              threadId={threadId}
              item={segment.item}
              matches={steerMatches}
              activeMatchIndex={activeMatchIndex}
            />
          );
        }
        return (
          <PlanUpdateWorkRow
            key={segment.id}
            threadId={threadId}
            turnId={turnId}
            item={segment.item}
          />
        );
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
        <div className="pt-2">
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
