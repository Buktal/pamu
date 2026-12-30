/**
 * Left chronological reply and step tree for the Call Trace workbench.
 * Renders fixed-geometry Pressable rows along a crisp hairline guide rail with
 * collapsible turn groups, roving tabindex Arrow/Home/End keyboard navigation, and scroll sync.
 */

import { cn } from "cn";
import {
  AlertCircle,
  ArrowLeftRight,
  Brain,
  ChevronDown,
  ChevronRight,
  GitFork,
  ListTodo,
  MessageSquare,
  MessageSquareText,
  Minimize2,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { SubagentStatusAvatar } from "@/features/threads/turn/SubagentSummaryRow";
import { ToolKindIcon } from "@/features/threads/turn/ToolCallRow";
import type { SimpleTranslateFn } from "@/i18n";
import { formatCompactTokens } from "@/lib/format";
import {
  formatTraceDuration,
  formatTracePromptPreview,
  type TraceStepEntry,
  type TraceTurnGroup,
} from "./traceModel";

interface TraceStepTreeProps {
  groups: readonly TraceTurnGroup[];
  selectedStepId: string | null;
  omittedOlderTurnCount?: number;
  onSelectStep: (stepId: string) => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
}

// Resolves the localized display title for one trace step row.
export function resolveTraceStepTitle(
  step: TraceStepEntry,
  t: SimpleTranslateFn,
): string {
  switch (step.kind) {
    case "user_turn":
      return t("trace.stepUserTurn");
    case "reasoning":
      return t("trace.stepReasoning");
    case "assistant_text":
      return t("trace.stepAssistantText");
    case "plan_update":
      return t("trace.stepPlanUpdate");
    case "compaction":
      return t("trace.stepCompaction");
    case "handoff":
      return t("trace.stepHandoff");
    case "fork_notice":
      return t("trace.stepForkNotice");
    case "permission_rule_audit":
      return t("trace.stepPermissionRuleAudit");
    case "failure":
      return t("trace.stepFailure");
    case "tool_call":
    case "subagent_summary":
      return step.title;
  }
}

// Renders the compact semantic leading icon matching each trace step kind.
export function TraceStepIcon({ step }: { step: TraceStepEntry }) {
  if (step.kind === "tool_call" && step.item?.kind === "tool_call") {
    return (
      <ToolKindIcon
        kind={step.item.toolKind}
        className={cn(
          "size-3.5 shrink-0",
          step.isAnomaly
            ? "text-destructive-surface-foreground"
            : "text-muted-foreground",
        )}
      />
    );
  }
  if (
    step.kind === "subagent_summary" &&
    step.item?.kind === "subagent_summary"
  ) {
    return (
      <SubagentStatusAvatar name={step.item.name} status={step.item.status} />
    );
  }
  const iconClass = cn(
    "size-3.5 shrink-0",
    step.isAnomaly
      ? "text-destructive-surface-foreground"
      : "text-muted-foreground",
  );
  switch (step.kind) {
    case "user_turn":
      return <MessageSquare className={iconClass} />;
    case "reasoning":
      return <Brain className={iconClass} />;
    case "assistant_text":
      return <MessageSquareText className={iconClass} />;
    case "plan_update":
      return <ListTodo className={iconClass} />;
    case "compaction":
      return <Minimize2 className={iconClass} />;
    case "handoff":
      return <ArrowLeftRight className={iconClass} />;
    case "fork_notice":
      return <GitFork className={iconClass} />;
    case "permission_rule_audit":
      return <ShieldCheck className={iconClass} />;
    case "failure":
      return (
        <AlertCircle className="size-3.5 shrink-0 text-destructive-surface-foreground" />
      );
    default:
      return <MessageSquare className={iconClass} />;
  }
}

// Renders one fixed-geometry selectable step row with roving tabindex inside a reply group.
function TraceStepRow({
  step,
  selected,
  onSelect,
  hidePreview = false,
  suppressRunningIndicator = false,
}: {
  step: TraceStepEntry;
  selected: boolean;
  onSelect: () => void;
  hidePreview?: boolean;
  suppressRunningIndicator?: boolean;
}) {
  const { t } = useTranslation();
  const label = resolveTraceStepTitle(step, t);
  const showPreview =
    !hidePreview && step.preview.trim().length > 0 && step.preview !== label;
  const showRunning = step.status === "running" && !suppressRunningIndicator;
  const durationLabel = showRunning
    ? t("trace.statusRunning")
    : step.kind !== "user_turn" && step.durationMs > 0
      ? formatTraceDuration(step.durationMs)
      : "";

  return (
    <Pressable
      type="button"
      role="option"
      tabIndex={selected ? 0 : -1}
      aria-selected={selected}
      data-testid={`trace-step-row-${step.kind}`}
      data-trace-step-id={step.id}
      onClick={onSelect}
      className={cn(
        "flex w-full min-w-0 items-start gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors duration-150 ease-out motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        selected ? "bg-selected text-foreground" : "hover:bg-hover",
      )}
    >
      <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
        <TraceStepIcon step={step} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "truncate text-sm font-medium",
              step.isAnomaly
                ? "text-destructive-surface-foreground"
                : "text-foreground",
            )}
          >
            {label}
          </span>
          {showRunning && (
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-info"
            />
          )}
          {step.isAnomaly && (
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-destructive"
            />
          )}
        </span>
        {showPreview && (
          <span className="truncate font-mono text-xs text-subtle-foreground">
            {step.preview}
          </span>
        )}
      </span>
      {durationLabel && (
        <span
          className={cn(
            "mt-0.5 shrink-0 font-mono text-xs tabular-nums",
            showRunning
              ? "text-info-surface-foreground"
              : step.isAnomaly
                ? "text-destructive-surface-foreground"
                : "text-subtle-foreground",
          )}
        >
          {durationLabel}
        </span>
      )}
    </Pressable>
  );
}

// Renders one sticky-headed collapsible turn group with its prompt and nested execution steps.
function TraceTurnSection({
  group,
  isFirst,
  collapsed,
  selectedStepId,
  onToggleCollapse,
  onSelectStep,
}: {
  group: TraceTurnGroup;
  isFirst: boolean;
  collapsed: boolean;
  selectedStepId: string | null;
  onToggleCollapse: () => void;
  onSelectStep: (stepId: string) => void;
}) {
  const { t } = useTranslation();
  const promptStep = group.steps.find((s) => s.kind === "user_turn");
  const childSteps = group.steps.filter((s) => s.kind !== "user_turn");
  const hasRunningChild = childSteps.some((s) => s.status === "running");

  return (
    <section className={cn(!collapsed && "pb-1.5")}>
      <Pressable
        type="button"
        aria-expanded={!collapsed}
        aria-label={t("trace.toggleTurnGroup")}
        onClick={onToggleCollapse}
        className={cn(
          "sticky top-0 z-10 flex w-full min-w-0 items-center justify-between gap-2 border-b border-border-subtle bg-panel px-3 py-1.5 text-left transition-colors duration-150 ease-out hover:bg-surface-hover motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          !isFirst && "border-t",
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {collapsed ? (
            <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground" />
          ) : (
            <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
          )}
          <span className="shrink-0 font-mono text-xs font-semibold tabular-nums text-muted-foreground">
            #{group.ordinal}
          </span>
          <span className="truncate text-xs text-subtle-foreground">
            {formatTracePromptPreview(group.turn.prompt) ||
              t("trace.stepUserTurn")}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums text-subtle-foreground">
          {group.usage && (
            <span>
              {t("trace.turnTokensCompact", {
                tokens: formatCompactTokens(group.usage.tokens.totalTokens),
              })}
            </span>
          )}
          <span>{formatTraceDuration(group.durationMs)}</span>
        </span>
      </Pressable>
      {!collapsed && (
        <div className="space-y-0.5 px-2 pt-1.5">
          {promptStep && (
            <TraceStepRow
              step={promptStep}
              selected={promptStep.id === selectedStepId}
              onSelect={() => onSelectStep(promptStep.id)}
              hidePreview
              suppressRunningIndicator={hasRunningChild}
            />
          )}
          {childSteps.length > 0 && (
            <div className="ml-3 space-y-0.5 border-l border-border-subtle pl-2">
              {childSteps.map((step) => (
                <TraceStepRow
                  key={step.id}
                  step={step}
                  selected={step.id === selectedStepId}
                  onSelect={() => onSelectStep(step.id)}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

// Renders all visible replies and nested execution steps with roving keyboard navigation.
export function TraceStepTree({
  groups,
  selectedStepId,
  omittedOlderTurnCount = 0,
  onSelectStep,
  onKeyDown,
}: TraceStepTreeProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement | null>(null);
  const [collapsedTurns, setCollapsedTurns] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  // Automatically expand a turn group when selection moves inside it via waterfall or prev/next controls.
  useEffect(() => {
    if (!selectedStepId) return;
    const ownerGroup = groups.find((group) =>
      group.steps.some((step) => step.id === selectedStepId),
    );
    if (!ownerGroup) return;
    setCollapsedTurns((prev) => {
      if (!prev.has(ownerGroup.turn.id)) return prev;
      const next = new Set(prev);
      next.delete(ownerGroup.turn.id);
      return next;
    });
  }, [groups, selectedStepId]);

  useEffect(() => {
    if (!selectedStepId || !listRef.current) return;
    const node = listRef.current.querySelector<HTMLElement>(
      `[data-trace-step-id="${CSS.escape(selectedStepId)}"]`,
    );
    if (!node) return;
    node.scrollIntoView({ block: "nearest" });
    if (
      listRef.current.contains(document.activeElement) &&
      document.activeElement !== node
    ) {
      node.focus({ preventScroll: true });
    }
  }, [selectedStepId]);

  const toggleTurn = (turnId: string) => {
    setCollapsedTurns((prev) => {
      const next = new Set(prev);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  };

  return (
    <div
      ref={listRef}
      role="listbox"
      aria-label={t("trace.treeAria")}
      data-testid="trace-step-tree"
      onKeyDown={onKeyDown}
      className="min-h-0 min-w-0 overflow-y-auto overscroll-y-contain focus-visible:outline-none"
    >
      {omittedOlderTurnCount > 0 && (
        <div
          data-testid="trace-omitted-notice"
          className="border-b border-border-subtle px-3.5 py-1.5 text-xs text-subtle-foreground"
        >
          {t("trace.omittedOlderTurnsNotice", {
            shown: groups.length,
            omitted: omittedOlderTurnCount,
          })}
        </div>
      )}
      {groups.map((group, idx) => (
        <TraceTurnSection
          key={group.turn.id}
          group={group}
          isFirst={idx === 0 && omittedOlderTurnCount === 0}
          collapsed={collapsedTurns.has(group.turn.id)}
          selectedStepId={selectedStepId}
          onToggleCollapse={() => toggleTurn(group.turn.id)}
          onSelectStep={onSelectStep}
        />
      ))}
    </div>
  );
}
