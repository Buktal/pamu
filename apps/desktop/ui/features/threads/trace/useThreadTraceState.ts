/**
 * Headless state hook powering the Call Trace workbench.
 * Fetches bounded preview-capped traces, overlays live streaming turns, refreshes usage
 * on turn settlement, handles CJK-IME-safe filtering, and binds Mod+F & Arrow-key navigation.
 */

import type { ThreadTraceSnapshot } from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getThreadTrace } from "@/agent/client";
import { useThreadProjection } from "@/agent/projection";
import { extractErrorMessage } from "@/i18n";
import { useShortcut } from "@/lib/shortcuts";
import {
  buildTraceModel,
  filterTraceTurnGroups,
  mergeTraceTurnsBounded,
  type TraceStepEntry,
} from "./traceModel";
import { buildTraceWaterfallLayout } from "./traceTimelineModel";

const LIVE_TICK_INTERVAL_MS = 250;

// Counts terminal turns inside a snapshot so newly settled turns trigger fresh SQLite usage loads.
function countTerminalTurns(
  turns: readonly { status: string }[] | undefined,
): number {
  if (!turns) return 0;
  let count = 0;
  for (const turn of turns) {
    if (
      turn.status === "completed" ||
      turn.status === "failed" ||
      turn.status === "interrupted"
    ) {
      count += 1;
    }
  }
  return count;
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
function useTraceDataLoader(threadId: string, terminalCount: number) {
  const [trace, setTrace] = useState<ThreadTraceSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const fetchTokenRef = useRef(0);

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
    setTrace(null);
    void loadTrace("initial");
  }, [loadTrace]);

  const traceTerminalCount = countTerminalTurns(trace?.turns);
  useEffect(() => {
    if (
      trace !== null &&
      !loading &&
      !refreshing &&
      terminalCount > traceTerminalCount
    ) {
      void loadTrace("refresh");
    }
  }, [
    loadTrace,
    loading,
    refreshing,
    terminalCount,
    trace,
    traceTerminalCount,
  ]);

  return { trace, loading, refreshing, error, nowMs, setNowMs, loadTrace };
}

// Registers Mod+F search focus and Arrow/Home/End keyboard navigation across visible trace steps.
function useTraceKeyboardNav(params: {
  visibleSteps: readonly TraceStepEntry[];
  selectedStepId: string | null;
  setSelectedStepId: (id: string | null) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
}) {
  const { visibleSteps, selectedStepId, setSelectedStepId, searchInputRef } =
    params;

  useShortcut(
    "find-in-thread",
    () => {
      const input = searchInputRef.current;
      if (!input) return false;
      input.focus();
      input.select();
      return true;
    },
    { scope: "thread", allowWhenModalOpen: false },
  );

  return useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (visibleSteps.length === 0) return;
      const currentIdx = Math.max(
        0,
        visibleSteps.findIndex((step) => step.id === selectedStepId),
      );
      if (event.key === "ArrowDown") {
        event.preventDefault();
        const next =
          visibleSteps[Math.min(visibleSteps.length - 1, currentIdx + 1)];
        if (next) setSelectedStepId(next.id);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        const prev = visibleSteps[Math.max(0, currentIdx - 1)];
        if (prev) setSelectedStepId(prev.id);
      } else if (event.key === "Home") {
        event.preventDefault();
        if (visibleSteps[0]) setSelectedStepId(visibleSteps[0].id);
      } else if (event.key === "End") {
        event.preventDefault();
        const last = visibleSteps[visibleSteps.length - 1];
        if (last) setSelectedStepId(last.id);
      }
    },
    [selectedStepId, setSelectedStepId, visibleSteps],
  );
}

// Coordinates data loading, live overlay, filters, waterfall layout, and selection for ThreadTraceView.
export function useThreadTraceState(threadId: string) {
  const [searchQuery, setSearchQuery] = useState("");
  const [onlyAnomalies, setOnlyAnomalies] = useState(false);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const projection = useThreadProjection(threadId);
  const liveSnapshot = projection?.snapshot ?? null;
  const terminalCount = countTerminalTurns(liveSnapshot?.turns);
  const loader = useTraceDataLoader(threadId, terminalCount);

  const prevThreadIdRef = useRef(threadId);
  useEffect(() => {
    if (prevThreadIdRef.current !== threadId) {
      prevThreadIdRef.current = threadId;
      setSelectedStepId(null);
      setSearchQuery("");
      setOnlyAnomalies(false);
    }
  }, [threadId]);

  const mergedResult = useMemo(
    () => mergeTraceTurnsBounded(loader.trace, liveSnapshot),
    [loader.trace, liveSnapshot],
  );
  const mergedTurns = mergedResult.turns;
  const model = useMemo(
    () =>
      buildTraceModel({
        turns: mergedTurns,
        turnUsage: loader.trace?.turnUsage ?? [],
        usageSummary: loader.trace?.usageSummary ?? null,
        nowMs: loader.nowMs,
      }),
    [
      mergedTurns,
      loader.trace?.turnUsage,
      loader.trace?.usageSummary,
      loader.nowMs,
    ],
  );

  useEffect(() => {
    if (!model.metrics.isLive) return;
    const timer = window.setInterval(
      () => loader.setNowMs(Date.now()),
      LIVE_TICK_INTERVAL_MS,
    );
    return () => window.clearInterval(timer);
  }, [loader.setNowMs, model.metrics.isLive]);

  const filtered = useMemo(
    () => filterTraceTurnGroups(model.groups, searchQuery, onlyAnomalies),
    [model.groups, searchQuery, onlyAnomalies],
  );
  const waterfall = useMemo(
    () => buildTraceWaterfallLayout(filtered.groups),
    [filtered.groups],
  );

  useEffect(() => {
    if (filtered.visibleSteps.length === 0) {
      if (selectedStepId !== null) setSelectedStepId(null);
      return;
    }
    if (!filtered.visibleSteps.some((step) => step.id === selectedStepId)) {
      setSelectedStepId(pickInitialStepId(filtered.visibleSteps));
    }
  }, [filtered.visibleSteps, selectedStepId]);

  const handleTreeKeyDown = useTraceKeyboardNav({
    visibleSteps: filtered.visibleSteps,
    selectedStepId,
    setSelectedStepId,
    searchInputRef,
  });

  const selectedStep = useMemo(
    () =>
      filtered.visibleSteps.find((step) => step.id === selectedStepId) ?? null,
    [filtered.visibleSteps, selectedStepId],
  );

  return {
    trace: loader.trace,
    loading: loader.loading,
    refreshing: loader.refreshing,
    error: loader.error,
    omittedOlderTurnCount:
      (loader.trace?.omittedOlderTurnCount ?? 0) + mergedResult.trimmedCount,
    totalTurnCount: Math.max(
      loader.trace?.totalTurnCount ?? 0,
      mergedTurns.length + mergedResult.trimmedCount,
    ),
    searchQuery,
    setSearchQuery,
    onlyAnomalies,
    setOnlyAnomalies,
    clearFilters: useCallback(() => {
      setSearchQuery("");
      setOnlyAnomalies(false);
    }, []),
    selectedStepId,
    setSelectedStepId,
    selectedStep,
    model,
    filtered,
    waterfall,
    searchInputRef,
    handleTreeKeyDown,
    refresh: () => void loader.loadTrace("refresh"),
    retry: () => void loader.loadTrace("initial"),
    nativeSession:
      liveSnapshot?.thread.nativeSessionId ??
      loader.trace?.thread.nativeSessionId ??
      null,
    activeThread: liveSnapshot?.thread ?? loader.trace?.thread ?? null,
  };
}
