/**
 * Connects `TitleBarTraceControls` in `DesktopShell` to the shared `useTraceToolbarStore`
 * and a shared search input ref so `Mod+F` in `ThreadTraceView` focuses the TitleBar input.
 */

import type { RefObject } from "react";
import { useMemo } from "react";
import { type ThreadStageMode, useTraceToolbarStore } from "@/state";
import type { TitleBarTraceControlsConfig } from "./TitleBarTraceControls";

// Builds `TitleBarTraceControlsConfig` when Trace stage mode is active and exposes live external session ID.
export function useTitleBarTraceControls(params: {
  stageMode: ThreadStageMode;
  searchInputRef: RefObject<HTMLInputElement | null>;
}): {
  traceControls: TitleBarTraceControlsConfig | null;
  traceNativeSession: string | null;
} {
  const { stageMode, searchInputRef } = params;
  const searchInput = useTraceToolbarStore((state) => state.searchInput);
  const setSearchInput = useTraceToolbarStore((state) => state.setSearchInput);
  const setSearchComposition = useTraceToolbarStore(
    (state) => state.setSearchComposition,
  );
  const onlyAnomalies = useTraceToolbarStore((state) => state.onlyAnomalies);
  const toggleOnlyAnomalies = useTraceToolbarStore(
    (state) => state.toggleOnlyAnomalies,
  );
  const anomalyCount = useTraceToolbarStore((state) => state.anomalyCount);
  const loading = useTraceToolbarStore((state) => state.loading);
  const refreshing = useTraceToolbarStore((state) => state.refreshing);
  const requestRefresh = useTraceToolbarStore((state) => state.requestRefresh);
  const nativeSession = useTraceToolbarStore((state) => state.nativeSession);

  const traceControls = useMemo<TitleBarTraceControlsConfig | null>(() => {
    if (stageMode !== "trace") return null;
    return {
      searchQuery: searchInput,
      onSearchQueryChange: setSearchInput,
      onSearchCompositionChange: setSearchComposition,
      searchInputRef,
      onlyAnomalies,
      anomalyCount,
      onToggleAnomalies: toggleOnlyAnomalies,
      loading,
      refreshing,
      onRefresh: requestRefresh,
    };
  }, [
    anomalyCount,
    loading,
    onlyAnomalies,
    refreshing,
    requestRefresh,
    searchInput,
    searchInputRef,
    setSearchComposition,
    setSearchInput,
    stageMode,
    toggleOnlyAnomalies,
  ]);

  return {
    traceControls,
    traceNativeSession: nativeSession,
  };
}
