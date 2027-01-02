/**
 * Headless state hook powering the Call Trace workbench.
 * Fetches bounded preview-capped traces, overlays live streaming turns, refreshes usage
 * on turn settlement, handles CJK-IME-safe filtering, and binds Mod+F & Arrow-key navigation.
 */

import {
  MAX_THREAD_TRACE_TURNS,
  type ThreadTraceSnapshot,
  type Turn,
} from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getThreadTrace } from "@/agent/client";
import { useThreadProjection } from "@/agent/projection";
import { startLiveElapsedTicker } from "@/features/threads/turn/liveElapsedTicker";
import { extractErrorMessage } from "@/i18n";
import { useShortcut } from "@/lib/shortcuts";
import { useTraceToolbarStore } from "@/state";
import {
  buildTraceModel,
  filterTraceTurnGroups,
  mergeTraceTurnsBounded,
  type TraceStepEntry,
  type TraceTurnGroup,
} from "./traceModel";
import { isTurnTerminal } from "./traceStepBuilders";
import { buildTraceWaterfallLayout } from "./traceTimelineModel";

export type TraceTreeNode =
  | { kind: "turn"; turnId: string; key: string }
  | { kind: "step"; stepId: string; turnId: string; key: string };

// Builds the flat ordered list of currently visible focusable WAI-ARIA tree nodes.
export function buildVisibleTraceTreeNodes(
  groups: readonly TraceTurnGroup[],
  collapsedTurns: ReadonlySet<string>,
): TraceTreeNode[] {
  const nodes: TraceTreeNode[] = [];
  for (const group of groups) {
    nodes.push({
      kind: "turn",
      turnId: group.turn.id,
      key: `turn:${group.turn.id}`,
    });
    if (!collapsedTurns.has(group.turn.id)) {
      for (const step of group.steps) {
        nodes.push({
          kind: "step",
          stepId: step.id,
          turnId: group.turn.id,
          key: `step:${step.id}`,
        });
      }
    }
  }
  return nodes;
}

// Selects the default focused step on initial trace load (latest anomaly first, else first step).
function pickInitialStepId(steps: readonly TraceStepEntry[]): string | null {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step?.isAnomaly) return step.id;
  }
  return steps[0]?.id ?? null;
}

// Manages initial fetch, race-free live turn-settlement refresh, and error state for one thread trace.
function useTraceDataLoader(threadId: string, liveTerminalTurnIdsKey: string) {
  const [trace, setTrace] = useState<ThreadTraceSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const fetchTokenRef = useRef(0);
  const seenLiveTerminalIdsRef = useRef<LRUCache<string, true>>(
    new LRUCache({ max: MAX_THREAD_TRACE_TURNS }),
  );
  const liveTerminalIdsRef = useRef(liveTerminalTurnIdsKey);
  liveTerminalIdsRef.current = liveTerminalTurnIdsKey;
  const seededWatermarkRef = useRef(false);

  const loadTrace = useCallback(
    async (mode: "initial" | "refresh") => {
      const token = ++fetchTokenRef.current;
      if (mode === "initial") setLoading(true);
      else setRefreshing(true);
      setError(null);
      try {
        const next = await getThreadTrace(threadId);
        if (fetchTokenRef.current !== token) return;
        setTrace(next);
        setNowMs(Date.now());
        seededWatermarkRef.current = true;
      } catch (err) {
        if (fetchTokenRef.current !== token) return;
        setError(extractErrorMessage(err));
      } finally {
        if (fetchTokenRef.current === token) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [threadId],
  );

  useEffect(() => {
    seededWatermarkRef.current = false;
    const nextSeen = new LRUCache<string, true>({
      max: MAX_THREAD_TRACE_TURNS,
    });
    if (liveTerminalIdsRef.current) {
      for (const id of liveTerminalIdsRef.current.split("\0")) {
        if (id) nextSeen.set(id, true);
      }
    }
    seenLiveTerminalIdsRef.current = nextSeen;
    setTrace(null);
    void loadTrace("initial");
    return () => {
      fetchTokenRef.current += 1;
    };
  }, [loadTrace]);

  useEffect(() => {
    if (
      trace === null ||
      !seededWatermarkRef.current ||
      loading ||
      refreshing ||
      !liveTerminalTurnIdsKey
    ) {
      return;
    }
    const ids = liveTerminalTurnIdsKey.split("\0");
    let hasNew = false;
    for (const id of ids) {
      if (id && !seenLiveTerminalIdsRef.current.has(id)) {
        seenLiveTerminalIdsRef.current.set(id, true);
        hasNew = true;
      }
    }
    if (hasNew) {
      void loadTrace("refresh");
    }
  }, [liveTerminalTurnIdsKey, loadTrace, loading, refreshing, trace]);

  return { trace, loading, refreshing, error, nowMs, setNowMs, loadTrace };
}

// Registers Mod+F search focus and full APG TreeView Arrow/Home/End navigation across visible nodes.
function useTraceKeyboardNav(params: {
  visibleNodes: readonly TraceTreeNode[];
  focusedNodeKey: string | null;
  setFocusedNodeKey: (key: string | null) => void;
  setSelectedStepId: (id: string | null) => void;
  collapsedTurns: ReadonlySet<string>;
  setTurnCollapsed: (turnId: string, collapsed: boolean) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
}) {
  const {
    visibleNodes,
    focusedNodeKey,
    setFocusedNodeKey,
    setSelectedStepId,
    collapsedTurns,
    setTurnCollapsed,
    searchInputRef,
  } = params;

  useShortcut(
    "find-in-thread",
    () => {
      const input = searchInputRef.current;
      if (!input) return false;
      input.focus();
      input.select();
      return true;
    },
    {
      scope: "thread",
      allowWhenModalOpen: false,
      containerRef: searchInputRef,
    },
  );

  const focusNode = useCallback(
    (node: TraceTreeNode | undefined) => {
      if (!node) return;
      setFocusedNodeKey(node.key);
      if (node.kind === "step") {
        setSelectedStepId(node.stepId);
      }
    },
    [setFocusedNodeKey, setSelectedStepId],
  );

  return useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (visibleNodes.length === 0) return;
      const currentIdx = Math.max(
        0,
        visibleNodes.findIndex((node) => node.key === focusedNodeKey),
      );
      const current = visibleNodes[currentIdx];
      if (event.key === "ArrowDown") {
        event.preventDefault();
        focusNode(
          visibleNodes[Math.min(visibleNodes.length - 1, currentIdx + 1)],
        );
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        focusNode(visibleNodes[Math.max(0, currentIdx - 1)]);
      } else if (event.key === "Home") {
        event.preventDefault();
        focusNode(visibleNodes[0]);
      } else if (event.key === "End") {
        event.preventDefault();
        focusNode(visibleNodes[visibleNodes.length - 1]);
      } else if (event.key === "ArrowRight" && current) {
        if (current.kind === "turn") {
          event.preventDefault();
          if (collapsedTurns.has(current.turnId)) {
            setTurnCollapsed(current.turnId, false);
          } else {
            const firstChild = visibleNodes[currentIdx + 1];
            if (firstChild?.kind === "step") focusNode(firstChild);
          }
        }
      } else if (event.key === "ArrowLeft" && current) {
        if (current.kind === "turn" && !collapsedTurns.has(current.turnId)) {
          event.preventDefault();
          setTurnCollapsed(current.turnId, true);
        } else if (current.kind === "step") {
          event.preventDefault();
          focusNode(
            visibleNodes.find(
              (node) => node.kind === "turn" && node.turnId === current.turnId,
            ),
          );
        }
      }
    },
    [collapsedTurns, focusNode, focusedNodeKey, setTurnCollapsed, visibleNodes],
  );
}

// Pauses live elapsed ticking while the page is hidden to avoid invisible recomputations.
function useTraceLiveTick(
  isLive: boolean,
  setNowMs: (ms: number) => void,
): void {
  useEffect(() => {
    if (!isLive) return;
    return startLiveElapsedTicker(0, () => setNowMs(Date.now()));
  }, [isLive, setNowMs]);
}

// Manages collapsible turn groups, visible tree nodes, and auto-expand strictly on `selectedStepId` changes.
function useTraceCollapseState(params: {
  groups: readonly TraceTurnGroup[];
  selectedStepId: string | null;
  focusedNodeKey: string | null;
  setFocusedNodeKey: (key: string | null) => void;
}) {
  const { groups, selectedStepId, focusedNodeKey, setFocusedNodeKey } = params;
  const [collapsedTurns, setCollapsedTurns] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const prevSelectedStepIdRef = useRef<string | null>(null);
  const visibleNodes = useMemo(
    () => buildVisibleTraceTreeNodes(groups, collapsedTurns),
    [collapsedTurns, groups],
  );

  useEffect(() => {
    if (prevSelectedStepIdRef.current === selectedStepId) return;
    prevSelectedStepIdRef.current = selectedStepId;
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
    setFocusedNodeKey(`step:${selectedStepId}`);
  }, [groups, selectedStepId, setFocusedNodeKey]);

  const toggleTurn = useCallback(
    (turnId: string) => {
      setCollapsedTurns((prev) => {
        const next = new Set(prev);
        if (next.has(turnId)) next.delete(turnId);
        else next.add(turnId);
        return next;
      });
      setFocusedNodeKey(`turn:${turnId}`);
    },
    [setFocusedNodeKey],
  );

  const setTurnCollapsed = useCallback((turnId: string, collapsed: boolean) => {
    setCollapsedTurns((prev) => {
      if (prev.has(turnId) === collapsed) return prev;
      const next = new Set(prev);
      if (collapsed) next.add(turnId);
      else next.delete(turnId);
      return next;
    });
  }, []);

  const resetCollapse = useCallback(() => {
    prevSelectedStepIdRef.current = null;
    setCollapsedTurns(new Set());
  }, []);

  const effectiveFocusedNodeKey = useMemo(() => {
    if (focusedNodeKey && visibleNodes.some((n) => n.key === focusedNodeKey)) {
      return focusedNodeKey;
    }
    if (selectedStepId) {
      const stepKey = `step:${selectedStepId}`;
      if (visibleNodes.some((n) => n.key === stepKey)) return stepKey;
      const owner = groups.find((g) =>
        g.steps.some((s) => s.id === selectedStepId),
      );
      if (owner) return `turn:${owner.turn.id}`;
    }
    return visibleNodes[0]?.key ?? null;
  }, [focusedNodeKey, groups, selectedStepId, visibleNodes]);

  return {
    collapsedTurns,
    visibleNodes,
    toggleTurn,
    setTurnCollapsed,
    resetCollapse,
    effectiveFocusedNodeKey,
  };
}

// Derives bounded merged turns, projected trace model, filtered groups, and waterfall layout.
function useTraceDerivedView(
  trace: ThreadTraceSnapshot | null,
  liveSnapshot: ReturnType<typeof useThreadProjection> extends infer P
    ? P extends { snapshot: infer S }
      ? S | null
      : null
    : null,
  nowMs: number,
  searchQuery: string,
  onlyAnomalies: boolean,
) {
  const mergedResult = useMemo(
    () => mergeTraceTurnsBounded(trace, liveSnapshot),
    [trace, liveSnapshot],
  );
  const model = useMemo(
    () =>
      buildTraceModel({
        turns: mergedResult.turns,
        turnUsage: trace?.turnUsage ?? [],
        usageSummary: trace?.usageSummary ?? null,
        nowMs,
      }),
    [mergedResult.turns, trace?.turnUsage, trace?.usageSummary, nowMs],
  );
  const filtered = useMemo(
    () => filterTraceTurnGroups(model.groups, searchQuery, onlyAnomalies),
    [model.groups, searchQuery, onlyAnomalies],
  );
  const waterfall = useMemo(
    () => buildTraceWaterfallLayout(filtered.groups),
    [filtered.groups],
  );
  return { mergedResult, model, filtered, waterfall };
}

export const TRACE_WATERFALL_COLLAPSE_BREAKPOINT_PX = 720;

// Resolves whether TraceWaterfallBar should be expanded given an optional user override and narrow container state.
export function resolveTraceWaterfallExpanded(
  manualOverride: boolean | null,
  isNarrowContainer: boolean,
): boolean {
  return manualOverride ?? !isNarrowContainer;
}

// Tracks raw vs IME-committed trace search text and anomalies-only toggle in the shared trace toolbar store.
function useTraceFilterState(threadId: string) {
  const searchInput = useTraceToolbarStore((state) => state.searchInput);
  const searchQuery = useTraceToolbarStore((state) => state.searchQuery);
  const onlyAnomalies = useTraceToolbarStore((state) => state.onlyAnomalies);
  const handleSearchInputChange = useTraceToolbarStore(
    (state) => state.setSearchInput,
  );
  const handleSearchCompositionChange = useTraceToolbarStore(
    (state) => state.setSearchComposition,
  );
  const setOnlyAnomalies = useTraceToolbarStore(
    (state) => state.setOnlyAnomalies,
  );
  const clearFilters = useTraceToolbarStore((state) => state.clearFilters);

  useEffect(() => {
    useTraceToolbarStore.getState().syncThread(threadId);
  }, [threadId]);

  return {
    searchInput,
    searchQuery,
    handleSearchInputChange,
    handleSearchCompositionChange,
    onlyAnomalies,
    setOnlyAnomalies,
    clearFilters,
  };
}

// Defaults TraceWaterfallBar to collapsed below 720px container width while honoring explicit user toggles.
function useTraceWaterfallCollapse(
  threadId: string,
  containerRef: React.RefObject<HTMLDivElement | null>,
) {
  const [isNarrow, setIsNarrow] = useState(false);
  const [manualOverride, setManualOverride] = useState<boolean | null>(null);
  const prevThreadIdRef = useRef(threadId);

  useEffect(() => {
    if (prevThreadIdRef.current !== threadId) {
      prevThreadIdRef.current = threadId;
      setManualOverride(null);
    }
  }, [threadId]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const updateWidth = (width: number) => {
      if (width <= 0) return;
      setIsNarrow(width < TRACE_WATERFALL_COLLAPSE_BREAKPOINT_PX);
    };
    updateWidth(element.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      updateWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [containerRef]);

  const waterfallExpanded = resolveTraceWaterfallExpanded(
    manualOverride,
    isNarrow,
  );
  const toggleWaterfallExpanded = useCallback(() => {
    setManualOverride((prev) => !resolveTraceWaterfallExpanded(prev, isNarrow));
  }, [isNarrow]);

  return { waterfallExpanded, toggleWaterfallExpanded };
}

// Publishes live trace metadata to traceToolbarStore and reacts to TitleBar refresh requests.
function useTraceToolbarBridge(params: {
  anomalyCount: number;
  loading: boolean;
  refreshing: boolean;
  nativeSession: string | null;
  onRefresh: () => void;
}) {
  const { anomalyCount, loading, refreshing, nativeSession, onRefresh } =
    params;
  const refreshNonce = useTraceToolbarStore((state) => state.refreshNonce);
  const lastRefreshNonceRef = useRef(refreshNonce);

  useEffect(() => {
    useTraceToolbarStore.getState().syncTraceStatus({
      anomalyCount,
      loading,
      refreshing,
      nativeSession,
    });
  }, [anomalyCount, loading, nativeSession, refreshing]);

  useEffect(() => {
    const prev = lastRefreshNonceRef.current;
    lastRefreshNonceRef.current = refreshNonce;
    if (refreshNonce > prev) {
      onRefresh();
    }
  }, [onRefresh, refreshNonce]);
}

// Resets trace collapse, selection, and filters on thread switches and picks an initial step when missing.
function useTraceSelectionSync(params: {
  threadId: string;
  visibleSteps: readonly TraceStepEntry[];
  selectedStepId: string | null;
  setSelectedStepId: (id: string | null) => void;
  setFocusedNodeKey: (key: string | null) => void;
  resetCollapse: () => void;
  clearFilters: () => void;
}): void {
  const {
    threadId,
    visibleSteps,
    selectedStepId,
    setSelectedStepId,
    setFocusedNodeKey,
    resetCollapse,
    clearFilters,
  } = params;
  const prevThreadIdRef = useRef(threadId);
  useEffect(() => {
    if (prevThreadIdRef.current !== threadId) {
      prevThreadIdRef.current = threadId;
      resetCollapse();
      setSelectedStepId(null);
      setFocusedNodeKey(null);
      clearFilters();
    }
  }, [
    resetCollapse,
    clearFilters,
    setFocusedNodeKey,
    setSelectedStepId,
    threadId,
  ]);

  useEffect(() => {
    if (visibleSteps.length === 0) {
      if (selectedStepId !== null) setSelectedStepId(null);
    } else if (!visibleSteps.some((step) => step.id === selectedStepId)) {
      setSelectedStepId(pickInitialStepId(visibleSteps));
    }
  }, [visibleSteps, selectedStepId, setSelectedStepId]);
}

// Extracts the trailing bounded set of terminal turn IDs so `seenLiveTerminalIdsRef` never thrashes past 500 turns.
export function extractBoundedLiveTerminalTurnIdsKey(
  turns: readonly Turn[] | undefined,
): string {
  if (!turns?.length) return "";
  return turns
    .filter((turn) => isTurnTerminal(turn.status))
    .slice(-MAX_THREAD_TRACE_TURNS)
    .map((turn) => turn.id)
    .join("\0");
}

// Resolves the currently selected step and provides a reveal-and-select callback that expands its turn group.
function useTraceSelectedStep(params: {
  groups: readonly TraceTurnGroup[];
  visibleSteps: readonly TraceStepEntry[];
  selectedStepId: string | null;
  setSelectedStepId: (id: string | null) => void;
  setFocusedNodeKey: (key: string | null) => void;
  setTurnCollapsed: (turnId: string, collapsed: boolean) => void;
}) {
  const {
    groups,
    visibleSteps,
    selectedStepId,
    setSelectedStepId,
    setFocusedNodeKey,
    setTurnCollapsed,
  } = params;
  const selectedStep = useMemo(
    () => visibleSteps.find((step) => step.id === selectedStepId) ?? null,
    [visibleSteps, selectedStepId],
  );
  const revealAndSelectStep = useCallback(
    (stepId: string) => {
      const owner = groups.find((g) => g.steps.some((s) => s.id === stepId));
      if (owner) setTurnCollapsed(owner.turn.id, false);
      setFocusedNodeKey(`step:${stepId}`);
      setSelectedStepId(stepId);
    },
    [groups, setFocusedNodeKey, setSelectedStepId, setTurnCollapsed],
  );
  return { selectedStep, revealAndSelectStep };
}

// Coordinates data loading, live overlay, filters, collapse state, waterfall layout, and selection for ThreadTraceView.
export function useThreadTraceState(
  threadId: string,
  externalSearchInputRef?: React.RefObject<HTMLInputElement | null>,
) {
  const filter = useTraceFilterState(threadId);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [focusedNodeKey, setFocusedNodeKey] = useState<string | null>(null);
  const fallbackSearchInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = externalSearchInputRef ?? fallbackSearchInputRef;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const projection = useThreadProjection(threadId);
  const liveSnapshot = projection?.hasNewerHistory
    ? null
    : (projection?.snapshot ?? null);
  const liveTerminalTurnIdsKey = useMemo(
    () => extractBoundedLiveTerminalTurnIdsKey(liveSnapshot?.turns),
    [liveSnapshot?.turns],
  );
  const loader = useTraceDataLoader(threadId, liveTerminalTurnIdsKey);
  const { mergedResult, model, filtered, waterfall } = useTraceDerivedView(
    loader.trace,
    liveSnapshot,
    loader.nowMs,
    filter.searchQuery,
    filter.onlyAnomalies,
  );
  useTraceLiveTick(model.metrics.isLive, loader.setNowMs);
  const collapse = useTraceCollapseState({
    groups: filtered.groups,
    selectedStepId,
    focusedNodeKey,
    setFocusedNodeKey,
  });
  useTraceSelectionSync({
    threadId,
    visibleSteps: filtered.visibleSteps,
    selectedStepId,
    setSelectedStepId,
    setFocusedNodeKey,
    resetCollapse: collapse.resetCollapse,
    clearFilters: filter.clearFilters,
  });
  const handleTreeKeyDown = useTraceKeyboardNav({
    visibleNodes: collapse.visibleNodes,
    focusedNodeKey: collapse.effectiveFocusedNodeKey,
    setFocusedNodeKey,
    setSelectedStepId,
    collapsedTurns: collapse.collapsedTurns,
    setTurnCollapsed: collapse.setTurnCollapsed,
    searchInputRef,
  });
  const waterfallState = useTraceWaterfallCollapse(threadId, containerRef);
  const nativeSession =
    liveSnapshot?.thread.nativeSessionId ??
    loader.trace?.thread.nativeSessionId ??
    null;
  const refresh = useCallback(
    () => void loader.loadTrace("refresh"),
    [loader.loadTrace],
  );
  useTraceToolbarBridge({
    anomalyCount: model.metrics.anomalyCount,
    loading: loader.loading,
    refreshing: loader.refreshing,
    nativeSession,
    onRefresh: refresh,
  });
  const { selectedStep, revealAndSelectStep } = useTraceSelectedStep({
    groups: filtered.groups,
    visibleSteps: filtered.visibleSteps,
    selectedStepId,
    setSelectedStepId,
    setFocusedNodeKey,
    setTurnCollapsed: collapse.setTurnCollapsed,
  });
  const totalTurnCount = Math.max(
    loader.trace?.totalTurnCount ?? 0,
    mergedResult.turns.length + mergedResult.trimmedCount,
  );
  return {
    trace: loader.trace,
    loading: loader.loading,
    refreshing: loader.refreshing,
    error: loader.error,
    omittedOlderTurnCount:
      (loader.trace?.omittedOlderTurnCount ?? 0) + mergedResult.trimmedCount,
    totalTurnCount,
    ...filter,
    containerRef,
    ...waterfallState,
    selectedStepId,
    setSelectedStepId,
    revealAndSelectStep,
    selectedStep,
    collapsedTurns: collapse.collapsedTurns,
    toggleTurn: collapse.toggleTurn,
    focusedNodeKey: collapse.effectiveFocusedNodeKey,
    setFocusedNodeKey,
    model,
    filtered,
    waterfall,
    searchInputRef,
    handleTreeKeyDown,
    refresh,
    retry: () => void loader.loadTrace("initial"),
    nativeSession,
    activeThread: liveSnapshot?.thread ?? loader.trace?.thread ?? null,
  };
}
