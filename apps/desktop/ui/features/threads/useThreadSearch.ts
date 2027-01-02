/**
 * Encapsulates in-thread Mod+F search state, primed cross-page search jump alignment,
 * match stepping, and scoped Mod+F / Escape-to-close / Escape-to-stop keyboard shortcuts
 * registered via the central `appShortcutRegistry` (zero standalone window keydown listeners).
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  type ThreadProjection,
  threadProjectionStore,
} from "@/agent/projection";
import { isImeComposing, useShortcut } from "@/lib/shortcuts";
import {
  isBlockingModalOpen,
  type PrimedThreadSearch,
  useNavigationStore,
} from "@/state";
import {
  buildTimelineRows,
  findTimelineMatches,
  stepSearchMatchIndex,
  type TimelineRow,
  type TimelineSearchMatch,
} from "./timeline/timelineModel";
import { shouldEscapeTriggerStop } from "./useThreadActions";

const EMPTY_SEARCH_MATCHES: readonly TimelineSearchMatch[] = [];

interface UseThreadSearchParams {
  threadId?: string | null;
  pendingInteractionTurnId?: string | null;
  rows: readonly TimelineRow[];
  anchorNonce: number;
  hasPendingInteraction: boolean;
  activeTurnInterruptible: boolean;
  containerRef?: { readonly current: Element | null };
  onInterrupt: () => Promise<void>;
}

// Returns whether live projection deltas should drive in-thread search matching.
export function isLiveSearchQueryActive(
  searchOpen: boolean,
  searchQuery: string,
): boolean {
  return searchOpen && searchQuery.trim().length > 0;
}

// Subscribes to the live thread projection only while in-thread search is active and rebuilds rows with pagination flags.
function useLiveSearchRows(
  threadId: string | null,
  enabled: boolean,
  pendingInteractionTurnId: string | null,
  fallbackRows: readonly TimelineRow[],
): readonly TimelineRow[] {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      enabled ? threadProjectionStore.subscribe(onStoreChange) : () => {},
    [enabled],
  );
  const getSnapshot = useCallback((): ThreadProjection | null => {
    if (!enabled || !threadId) return null;
    return threadProjectionStore.getState().projections[threadId] ?? null;
  }, [enabled, threadId]);
  const liveProjection = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getSnapshot,
  );
  const liveTurns = liveProjection?.snapshot?.turns ?? null;
  const liveHasNewerHistory = liveProjection?.hasNewerHistory ?? false;
  return useMemo(
    () =>
      enabled && liveTurns
        ? buildTimelineRows(
            liveTurns,
            pendingInteractionTurnId,
            liveHasNewerHistory,
          )
        : fallbackRows,
    [
      enabled,
      fallbackRows,
      liveHasNewerHistory,
      liveTurns,
      pendingInteractionTurnId,
    ],
  );
}

// Resolves the best matching index for a primed workspace-search jump inside the loaded rows.
function findPrimedSearchMatchIndex(
  rows: readonly TimelineRow[],
  matches: readonly TimelineSearchMatch[],
  primedSearch: PrimedThreadSearch,
): number {
  const preferredIdx = primedSearch.matchKind
    ? matches.findIndex(
        (match) =>
          rows[match.rowIndex]?.turnId === primedSearch.turnId &&
          (primedSearch.matchKind === "user"
            ? match.targetKind === "user_prompt"
            : match.targetKind !== "user_prompt"),
      )
    : -1;
  if (preferredIdx >= 0) return preferredIdx;
  return matches.findIndex(
    (match) => rows[match.rowIndex]?.turnId === primedSearch.turnId,
  );
}

// Registers scoped Mod+F search open and Escape close-or-stop shortcuts for the active thread.
function useThreadSearchShortcuts({
  searchOpen,
  openSearch,
  closeSearch,
  hasPendingInteraction,
  activeTurnInterruptible,
  containerRef,
  onInterrupt,
}: {
  searchOpen: boolean;
  openSearch: () => void;
  closeSearch: () => void;
  hasPendingInteraction: boolean;
  activeTurnInterruptible: boolean;
  containerRef?: { readonly current: Element | null };
  onInterrupt: () => Promise<void>;
}) {
  useShortcut(
    "find-in-thread",
    () => {
      openSearch();
      return true;
    },
    { scope: "thread", allowWhenModalOpen: false, containerRef },
  );

  useShortcut(
    "close-view",
    (event) => {
      const blockingModalOpen = isBlockingModalOpen();
      if (searchOpen && !blockingModalOpen) {
        closeSearch();
        return true;
      }

      if (
        shouldEscapeTriggerStop({
          defaultPrevented: event.defaultPrevented,
          isComposing: isImeComposing(event),
          blockingModalOpen,
          searchOpen,
          hasPendingInteraction,
          hasInterruptibleTurn: activeTurnInterruptible,
          composedPath: event.composedPath(),
        })
      ) {
        void onInterrupt();
        return true;
      }
      return false;
    },
    { scope: "thread", allowWhenModalOpen: false, containerRef },
  );
}

// Tracks raw vs IME-committed in-thread search text, active match index, and jump nonce.
function useThreadSearchQueryState(
  searchOpen: boolean,
  primedSearch: PrimedThreadSearch | null,
) {
  const [searchQuery, setSearchQuery] = useState("");
  const [committedSearchQuery, setCommittedSearchQuery] = useState("");
  const searchQueryRef = useRef("");
  const committedSearchQueryRef = useRef("");
  const composingRef = useRef(false);
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [searchJumpNonce, setSearchJumpNonce] = useState(0);

  // Clears query and match selection whenever search closes from any trigger (TitleBar, X, Esc, or thread switch).
  useEffect(() => {
    if (!searchOpen) {
      searchQueryRef.current = "";
      committedSearchQueryRef.current = "";
      composingRef.current = false;
      setSearchQuery("");
      setCommittedSearchQuery("");
      setActiveMatchIndex(0);
      setSearchJumpNonce(0);
    }
  }, [searchOpen]);

  // Primes in-thread search highlighting from a workspace search jump once received.
  const appliedPrimedNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!primedSearch || primedSearch.nonce === appliedPrimedNonceRef.current) {
      return;
    }
    appliedPrimedNonceRef.current = primedSearch.nonce;
    searchQueryRef.current = primedSearch.query;
    committedSearchQueryRef.current = primedSearch.query;
    composingRef.current = false;
    setSearchQuery(primedSearch.query);
    setCommittedSearchQuery(primedSearch.query);
    setSearchJumpNonce(0);
  }, [primedSearch]);

  const handleSearchQueryChange = useCallback((nextQuery: string) => {
    searchQueryRef.current = nextQuery;
    setSearchQuery(nextQuery);
    if (composingRef.current) return;
    if (nextQuery === committedSearchQueryRef.current) return;
    committedSearchQueryRef.current = nextQuery;
    setCommittedSearchQuery(nextQuery);
    setActiveMatchIndex(0);
    if (nextQuery.trim().length > 0) {
      setSearchJumpNonce((value) => value + 1);
    } else {
      setSearchJumpNonce(0);
    }
  }, []);

  const handleSearchCompositionChange = useCallback((composing: boolean) => {
    composingRef.current = composing;
    if (composing) return;
    const settled = searchQueryRef.current;
    if (settled === committedSearchQueryRef.current) return;
    committedSearchQueryRef.current = settled;
    setCommittedSearchQuery(settled);
    setActiveMatchIndex(0);
    if (settled.trim().length > 0) {
      setSearchJumpNonce((value) => value + 1);
    } else {
      setSearchJumpNonce(0);
    }
  }, []);

  return {
    searchQuery,
    committedSearchQuery,
    activeMatchIndex,
    setActiveMatchIndex,
    searchJumpNonce,
    setSearchJumpNonce,
    handleSearchQueryChange,
    handleSearchCompositionChange,
  };
}

// Manages in-thread Mod+F search query, match navigation, primed workspace-search jump alignment, and scoped shortcuts.
export function useThreadSearch({
  threadId = null,
  pendingInteractionTurnId = null,
  rows,
  anchorNonce,
  hasPendingInteraction,
  activeTurnInterruptible,
  containerRef,
  onInterrupt,
}: UseThreadSearchParams) {
  const searchOpen = useNavigationStore((state) => state.searchOpen);
  const searchFocusNonce = useNavigationStore(
    (state) => state.searchFocusNonce,
  );
  const primedSearch = useNavigationStore((state) => state.primedSearch);
  const setSearchOpen = useNavigationStore((state) => state.setSearchOpen);
  const queryState = useThreadSearchQueryState(searchOpen, primedSearch);
  const {
    searchQuery,
    committedSearchQuery,
    activeMatchIndex,
    setActiveMatchIndex,
    searchJumpNonce,
    setSearchJumpNonce,
    handleSearchQueryChange,
    handleSearchCompositionChange,
  } = queryState;

  const hasActiveSearchQuery = isLiveSearchQueryActive(
    searchOpen,
    committedSearchQuery,
  );
  const searchRows = useLiveSearchRows(
    threadId,
    hasActiveSearchQuery,
    pendingInteractionTurnId,
    rows,
  );
  const matches = useMemo(
    () =>
      hasActiveSearchQuery
        ? findTimelineMatches(searchRows, committedSearchQuery)
        : EMPTY_SEARCH_MATCHES,
    [committedSearchQuery, hasActiveSearchQuery, searchRows],
  );
  // Derive an always-valid match index during render so streaming hits never flash "0 / 1".
  const effectiveActiveMatchIndex =
    matches.length === 0
      ? -1
      : activeMatchIndex >= 0 && activeMatchIndex < matches.length
        ? activeMatchIndex
        : 0;

  const openSearch = useCallback(() => setSearchOpen(true), [setSearchOpen]);
  const closeSearch = useCallback(() => setSearchOpen(false), [setSearchOpen]);

  // Aligns active match highlight and drives search scroll to the matched row inside the anchored turn.
  const appliedMatchJumpKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!primedSearch || !searchOpen) return;
    if (!searchRows.some((row) => row.turnId === primedSearch.turnId)) return;
    const jumpKey = `${primedSearch.nonce}:${anchorNonce}`;
    if (appliedMatchJumpKeyRef.current === jumpKey) return;

    const matchIdx = findPrimedSearchMatchIndex(
      searchRows,
      matches,
      primedSearch,
    );
    if (matchIdx >= 0) {
      appliedMatchJumpKeyRef.current = jumpKey;
      setActiveMatchIndex(matchIdx);
      setSearchJumpNonce((value) => value + 1);
    }
  }, [
    anchorNonce,
    matches,
    primedSearch,
    searchOpen,
    searchRows,
    setActiveMatchIndex,
    setSearchJumpNonce,
  ]);

  const stepSearch = useCallback(
    (direction: 1 | -1) => {
      if (matches.length === 0) return;
      setActiveMatchIndex((prev) => {
        const normalized = prev >= 0 && prev < matches.length ? prev : 0;
        return stepSearchMatchIndex(normalized, matches.length, direction);
      });
      setSearchJumpNonce((value) => value + 1);
    },
    [matches.length, setActiveMatchIndex, setSearchJumpNonce],
  );

  useThreadSearchShortcuts({
    searchOpen,
    openSearch,
    closeSearch,
    hasPendingInteraction,
    activeTurnInterruptible,
    containerRef,
    onInterrupt,
  });

  return {
    searchOpen,
    searchFocusNonce,
    primedSearch: primedSearch as PrimedThreadSearch | null,
    searchQuery,
    committedSearchQuery,
    searchRows,
    matches,
    effectiveActiveMatchIndex,
    searchJumpNonce,
    closeSearch,
    stepSearch,
    handleSearchQueryChange,
    handleSearchCompositionChange,
  };
}
