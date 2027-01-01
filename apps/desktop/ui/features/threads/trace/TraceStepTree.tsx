/**
 * Virtualized left chronological reply and step tree for the Call Trace workbench.
 * Renders fixed-geometry Pressable rows via `@tanstack/react-virtual` along a crisp hairline guide
 * rail with collapsible turn groups, roving tabindex Arrow/Home/End keyboard navigation, and scroll sync.
 */

import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "cn";
import {
  AlertCircle,
  ArrowLeftRight,
  Brain,
  ChevronDown,
  ChevronRight,
  CornerUpRight,
  GitFork,
  ListTodo,
  MessageSquare,
  MessageSquareText,
  Minimize2,
  ShieldBan,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { SubagentStatusAvatar } from "@/features/threads/subagents/SubagentSummaryRow";
import { escapeAttrValue } from "@/features/threads/timeline/timelineDomPort";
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
  collapsedTurns?: ReadonlySet<string>;
  focusedNodeKey?: string | null;
  omittedOlderTurnCount?: number;
  onToggleTurn?: (turnId: string) => void;
  onSelectStep: (stepId: string) => void;
  onFocusNode?: (nodeKey: string) => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
}

type FlatTraceRow =
  | {
      kind: "turn";
      key: string;
      group: TraceTurnGroup;
      isFirst: boolean;
      collapsed: boolean;
      setSize: number;
      posInSet: number;
    }
  | {
      kind: "step";
      key: string;
      step: TraceStepEntry;
      isPrompt: boolean;
      hasRunningChild: boolean;
      setSize: number;
      posInSet: number;
    };

// Resolves the localized display title for one trace step row.
export function resolveTraceStepTitle(
  step: TraceStepEntry,
  t: SimpleTranslateFn,
): string {
  switch (step.kind) {
    case "user_turn":
      return t("trace.stepUserTurn");
    case "user_steer":
      return t("trace.stepUserSteer");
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
    case "user_steer":
      return <CornerUpRight className={iconClass} />;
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
      return step.item?.kind === "permission_rule_audit" &&
        step.item.effect === "deny" ? (
        <ShieldBan className={iconClass} />
      ) : (
        <ShieldCheck className={iconClass} />
      );
    case "failure":
      return (
        <AlertCircle className="size-3.5 shrink-0 text-destructive-surface-foreground" />
      );
    default:
      return <MessageSquare className={iconClass} />;
  }
}

// Flattens turn headers and expanded steps into one linear list for virtualized rendering.
function buildFlatTraceRows(
  groups: readonly TraceTurnGroup[],
  collapsedTurns: ReadonlySet<string>,
): FlatTraceRow[] {
  const rows: FlatTraceRow[] = [];
  for (let idx = 0; idx < groups.length; idx += 1) {
    const group = groups[idx];
    if (!group) continue;
    const collapsed = collapsedTurns.has(group.turn.id);
    rows.push({
      kind: "turn",
      key: `turn:${group.turn.id}`,
      group,
      isFirst: idx === 0,
      collapsed,
      setSize: groups.length,
      posInSet: idx + 1,
    });
    if (collapsed) continue;
    const promptStep = group.steps.find((s) => s.kind === "user_turn");
    const childSteps = group.steps.filter((s) => s.kind !== "user_turn");
    const hasRunningChild = childSteps.some((s) => s.status === "running");
    const ordered = promptStep ? [promptStep, ...childSteps] : childSteps;
    for (let stepIdx = 0; stepIdx < ordered.length; stepIdx += 1) {
      const step = ordered[stepIdx];
      if (!step) continue;
      rows.push({
        kind: "step",
        key: `step:${step.id}`,
        step,
        isPrompt: step.kind === "user_turn",
        hasRunningChild,
        setSize: ordered.length,
        posInSet: stepIdx + 1,
      });
    }
  }
  return rows;
}

// Renders one fixed-geometry selectable step row with roving tabindex inside a reply group.
function TraceStepRow({
  step,
  selected,
  tabStop,
  setSize,
  posInSet,
  onSelect,
  hidePreview = false,
  suppressRunningIndicator = false,
}: {
  step: TraceStepEntry;
  selected: boolean;
  tabStop: boolean;
  setSize: number;
  posInSet: number;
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
      role="treeitem"
      aria-level={2}
      aria-setsize={setSize}
      aria-posinset={posInSet}
      tabIndex={tabStop ? 0 : -1}
      aria-selected={selected}
      data-testid={`trace-step-row-${step.kind}`}
      data-trace-step-id={step.id}
      data-trace-tree-node={`step:${step.id}`}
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

// Renders one collapsible turn header row inside the virtualized trace tree.
function TraceTurnHeaderRow({
  group,
  isFirst,
  collapsed,
  selectedStepId,
  focusedNodeKey,
  setSize,
  posInSet,
  onToggleCollapse,
}: {
  group: TraceTurnGroup;
  isFirst: boolean;
  collapsed: boolean;
  selectedStepId: string | null;
  focusedNodeKey: string | null;
  setSize: number;
  posInSet: number;
  onToggleCollapse: () => void;
}) {
  const { t } = useTranslation();
  const turnNodeKey = `turn:${group.turn.id}`;
  const holdsCollapsedSelection =
    collapsed &&
    selectedStepId !== null &&
    group.steps.some((s) => s.id === selectedStepId);
  const turnTabStop =
    focusedNodeKey !== null
      ? focusedNodeKey === turnNodeKey
      : holdsCollapsedSelection;

  return (
    <Pressable
      type="button"
      role="treeitem"
      aria-level={1}
      aria-setsize={setSize}
      aria-posinset={posInSet}
      aria-expanded={!collapsed}
      aria-selected={holdsCollapsedSelection}
      tabIndex={turnTabStop ? 0 : -1}
      data-trace-tree-node={turnNodeKey}
      onClick={onToggleCollapse}
      className={cn(
        "flex w-full min-w-0 items-center justify-between gap-2 border-b border-border-subtle bg-panel px-3 py-1.5 text-left transition-colors duration-150 ease-out hover:bg-surface-hover motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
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
  );
}

// Resolves whether one flattened tree row owns the roving `tabIndex={0}` stop.
function isFlatRowTabStop(
  row: FlatTraceRow,
  focusedNodeKey: string | null,
  selectedStepId: string | null,
): boolean {
  if (row.kind === "turn") {
    const holdsCollapsedSelection =
      row.collapsed &&
      selectedStepId !== null &&
      row.group.steps.some((step) => step.id === selectedStepId);
    return focusedNodeKey !== null
      ? focusedNodeKey === row.key
      : holdsCollapsedSelection;
  }
  return (
    focusedNodeKey === row.key ||
    (focusedNodeKey === null && row.step.id === selectedStepId)
  );
}

// Resolves the fallback roving focus target when the active row is virtualized out of view.
function resolveFallbackTabStopKey(
  groups: readonly TraceTurnGroup[],
  flatRows: readonly FlatTraceRow[],
  focusedNodeKey: string | null,
  selectedStepId: string | null,
): string | null {
  if (focusedNodeKey !== null) {
    if (flatRows.some((row) => row.key === focusedNodeKey)) {
      return focusedNodeKey;
    }
  }
  if (selectedStepId !== null) {
    const directStepKey = `step:${selectedStepId}`;
    if (flatRows.some((row) => row.key === directStepKey)) {
      return directStepKey;
    }
    const owner = groups.find((group) =>
      group.steps.some((step) => step.id === selectedStepId),
    );
    if (owner) {
      const turnKey = `turn:${owner.turn.id}`;
      if (flatRows.some((row) => row.key === turnKey)) return turnKey;
    }
  }
  return flatRows[0]?.key ?? null;
}

// Renders all visible replies and nested execution steps with virtualized roving tabindex TreeView navigation.
// Focuses a mounted trace tree node by key without hijacking scroll position.
function focusNodeByKey(container: HTMLElement | null, key: string): boolean {
  if (!container) return false;
  const node = container.querySelector<HTMLElement>(
    `[data-trace-tree-node="${escapeAttrValue(key)}"]`,
  );
  if (!node) return false;
  if (document.activeElement !== node) {
    node.focus({ preventScroll: true });
  }
  return true;
}

// Renders one virtualized turn-header or step row inside `TraceStepTree`.
function TraceTreeVirtualRow({
  row,
  selectedStepId,
  focusedNodeKey,
  onToggleTurn,
  onFocusNode,
  onSelectStep,
}: {
  row: FlatTraceRow;
  selectedStepId: string | null;
  focusedNodeKey: string | null;
  onToggleTurn: (turnId: string) => void;
  onFocusNode?: (nodeKey: string) => void;
  onSelectStep: (stepId: string) => void;
}) {
  if (row.kind === "turn") {
    return (
      <TraceTurnHeaderRow
        group={row.group}
        isFirst={row.isFirst}
        collapsed={row.collapsed}
        selectedStepId={selectedStepId}
        focusedNodeKey={focusedNodeKey}
        setSize={row.setSize}
        posInSet={row.posInSet}
        onToggleCollapse={() => onToggleTurn(row.group.turn.id)}
      />
    );
  }
  return (
    <div
      className={cn(
        "px-2 py-0.5",
        !row.isPrompt && "ml-5 border-l border-border-subtle pl-2",
      )}
    >
      <TraceStepRow
        step={row.step}
        selected={row.step.id === selectedStepId}
        tabStop={isFlatRowTabStop(row, focusedNodeKey, selectedStepId)}
        setSize={row.setSize}
        posInSet={row.posInSet}
        hidePreview={row.isPrompt}
        suppressRunningIndicator={row.isPrompt && row.hasRunningChild}
        onSelect={() => {
          onFocusNode?.(row.key);
          onSelectStep(row.step.id);
        }}
      />
    </div>
  );
}

// Reconciles keyboard focus after TanStack Virtual scrolls or mounts the target node.
function flushPendingTraceTreeFocus(
  listEl: HTMLDivElement | null,
  flatRows: readonly FlatTraceRow[],
  virtualItems: readonly { key: unknown }[],
  pendingKey: string | null,
): string | null {
  if (!pendingKey || !listEl) return pendingKey;
  if (!flatRows.some((row) => row.key === pendingKey)) return null;
  if (!virtualItems.some((item) => String(item.key) === pendingKey)) {
    return pendingKey;
  }
  const active = document.activeElement;
  if (active && active !== document.body && !listEl.contains(active)) {
    return null;
  }
  return focusNodeByKey(listEl, pendingKey) ? null : pendingKey;
}

export function TraceStepTree({
  groups,
  selectedStepId,
  collapsedTurns: controlledCollapsed,
  focusedNodeKey: controlledFocusedNodeKey = null,
  omittedOlderTurnCount = 0,
  onToggleTurn,
  onSelectStep,
  onFocusNode,
  onKeyDown,
}: TraceStepTreeProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastRevealedNodeKeyRef = useRef<string | null>(null);
  const pendingFocusNodeKeyRef = useRef<string | null>(null);
  const [localCollapsed, setLocalCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const collapsedTurns = controlledCollapsed ?? localCollapsed;
  const flatRows = useMemo(
    () => buildFlatTraceRows(groups, collapsedTurns),
    [groups, collapsedTurns],
  );
  const flatRowsRef = useRef(flatRows);
  flatRowsRef.current = flatRows;
  const virtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => listRef.current,
    estimateSize: (index) => (flatRows[index]?.kind === "turn" ? 32 : 44),
    overscan: 12,
    initialRect: { width: 320, height: 640 },
    getItemKey: (index) => flatRows[index]?.key ?? index,
  });

  const targetNodeKey =
    controlledFocusedNodeKey ??
    (selectedStepId ? `step:${selectedStepId}` : null);
  const virtualItems = virtualizer.getVirtualItems();
  const virtualItemsRef = useRef(virtualItems);
  virtualItemsRef.current = virtualItems;
  const virtualWindowKey = JSON.stringify(
    virtualItems.map((item) => String(item.key)),
  );
  const hasMountedTabStop = virtualItems.some((virtualRow) => {
    const row = flatRows[virtualRow.index];
    return (
      row !== undefined &&
      isFlatRowTabStop(row, controlledFocusedNodeKey, selectedStepId)
    );
  });

  // Scroll only when the focused/selected target key changes so live ticks never hijack manual scrolling.
  useEffect(() => {
    if (!targetNodeKey || !listRef.current) {
      pendingFocusNodeKeyRef.current = null;
      lastRevealedNodeKeyRef.current = targetNodeKey;
      return;
    }
    if (lastRevealedNodeKeyRef.current === targetNodeKey) return;
    lastRevealedNodeKeyRef.current = targetNodeKey;
    const focusInsideTree = listRef.current.contains(document.activeElement);
    const rowIndex = flatRowsRef.current.findIndex(
      (row) => row.key === targetNodeKey,
    );
    if (rowIndex >= 0) {
      virtualizer.scrollToIndex(rowIndex, { align: "auto" });
      if (focusInsideTree) {
        pendingFocusNodeKeyRef.current = focusNodeByKey(
          listRef.current,
          targetNodeKey,
        )
          ? null
          : targetNodeKey;
      }
    } else if (focusInsideTree) {
      pendingFocusNodeKeyRef.current = null;
    }
  }, [targetNodeKey, virtualizer]);

  // Flush deferred keyboard focus once TanStack Virtual mounts the scrolled-to target node.
  useEffect(() => {
    void virtualWindowKey;
    pendingFocusNodeKeyRef.current = flushPendingTraceTreeFocus(
      listRef.current,
      flatRowsRef.current,
      virtualItemsRef.current,
      pendingFocusNodeKeyRef.current,
    );
  }, [virtualWindowKey]);

  const toggleTurn = (turnId: string) => {
    if (onToggleTurn) {
      onToggleTurn(turnId);
      return;
    }
    setLocalCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  };

  const handleTreeKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement | null;
    if (!target?.closest('[role="treeitem"]')) return;
    onKeyDown(event);
  };

  const handleContainerFocus = (event: React.FocusEvent<HTMLDivElement>) => {
    if (event.target !== listRef.current) return;
    const fallbackKey = resolveFallbackTabStopKey(
      groups,
      flatRows,
      controlledFocusedNodeKey,
      selectedStepId,
    );
    if (!fallbackKey) return;
    const rowIndex = flatRows.findIndex((row) => row.key === fallbackKey);
    if (rowIndex >= 0) virtualizer.scrollToIndex(rowIndex, { align: "auto" });
    pendingFocusNodeKeyRef.current = focusNodeByKey(
      listRef.current,
      fallbackKey,
    )
      ? null
      : fallbackKey;
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-col">
      {omittedOlderTurnCount > 0 && (
        <div
          data-testid="trace-omitted-notice"
          className="shrink-0 border-b border-border-subtle px-3.5 py-1.5 text-xs text-subtle-foreground"
        >
          {t("trace.omittedOlderTurnsNotice", {
            shown: groups.length,
            omitted: omittedOlderTurnCount,
          })}
        </div>
      )}
      <div
        ref={listRef}
        role="tree"
        tabIndex={!hasMountedTabStop && flatRows.length > 0 ? 0 : undefined}
        aria-label={t("trace.treeAria")}
        data-testid="trace-step-tree"
        onFocus={handleContainerFocus}
        onKeyDown={handleTreeKeyDown}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-y-contain focus-visible:outline-none"
      >
        <div
          style={{ height: virtualizer.getTotalSize() }}
          className="relative w-full"
        >
          {virtualItems.map((virtualRow) => {
            const row = flatRows[virtualRow.index];
            if (!row) return null;
            return (
              <div
                key={row.key}
                data-index={virtualRow.index}
                ref={virtualizer.measureElement}
                style={{ transform: `translateY(${virtualRow.start}px)` }}
                className="absolute top-0 left-0 w-full"
              >
                <TraceTreeVirtualRow
                  row={row}
                  selectedStepId={selectedStepId}
                  focusedNodeKey={controlledFocusedNodeKey}
                  onToggleTurn={toggleTurn}
                  onFocusNode={onFocusNode}
                  onSelectStep={onSelectStep}
                />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
