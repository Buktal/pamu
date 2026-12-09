/**
 * Encapsulates in-thread Mod+F search state, primed cross-page search jump alignment,
 * match stepping, and scoped Mod+F / Escape-to-close / Escape-to-stop keyboard shortcuts
 * registered via the central `appShortcutRegistry` (zero standalone window keydown listeners).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isTargetInsideCodeEditor } from "@/features/workspace-pane/file-editor";
import { isImeComposing, useShortcut } from "@/lib/shortcuts";
import {
  isBlockingModalOpen,
  type PrimedThreadSearch,
  useThreadNavigationStore,
} from "@/state";
import {
  findTimelineMatches,
  stepSearchMatchIndex,
  type TimelineRow,
} from "./timeline/timelineModel";
import { shouldEscapeTriggerStop } from "./useThreadActions";

interface UseThreadSearchParams {
  rows: readonly TimelineRow[];
  anchorNonce: number;
  hasPendingInteraction: boolean;
  activeTurnInterruptible: boolean;
  onInterrupt: () => Promise<void>;
}

// Manages in-thread Mod+F search query, match navigation, primed workspace-search jump alignment, and scoped shortcuts.
export function useThreadSearch({
  rows,
  anchorNonce,
  hasPendingInteraction,
  activeTurnInterruptible,
  onInterrupt,
}: UseThreadSearchParams) {
  const searchOpen = useThreadNavigationStore((state) => state.searchOpen);
  const searchFocusNonce = useThreadNavigationStore(
    (state) => state.searchFocusNonce,
  );
  const primedSearch = useThreadNavigationStore((state) => state.primedSearch);
  const setSearchOpen = useThreadNavigationStore(
    (state) => state.setSearchOpen,
  );

  const [searchQuery, setSearchQuery] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [searchJumpNonce, setSearchJumpNonce] = useState(0);

  const matches = useMemo(
    () => (searchOpen ? findTimelineMatches(rows, searchQuery) : []),
    [rows, searchOpen, searchQuery],
  );
  // Derive an always-valid match index during render so streaming hits never flash "0 / 1".
  const effectiveActiveMatchIndex =
    matches.length === 0
      ? -1
      : activeMatchIndex >= 0 && activeMatchIndex < matches.length
        ? activeMatchIndex
        : 0;

  // Opens the active thread's in-thread search bar.
  const openSearch = useCallback(() => {
    setSearchOpen(true);
  }, [setSearchOpen]);

  // Closes the active thread's in-thread search bar and clears primed jump state.
  const closeSearch = useCallback(() => {
    setSearchOpen(false);
  }, [setSearchOpen]);

  // Clears query and match selection whenever search closes from any trigger (TitleBar, X, Esc, or thread switch).
  useEffect(() => {
    if (!searchOpen) {
      setSearchQuery("");
      setActiveMatchIndex(0);
    }
  }, [searchOpen]);

  // Primes in-thread search highlighting from a workspace search jump once received.
  const appliedPrimedNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!primedSearch || primedSearch.nonce === appliedPrimedNonceRef.current) {
      return;
    }
    appliedPrimedNonceRef.current = primedSearch.nonce;
    setSearchQuery(primedSearch.query);
  }, [primedSearch]);

  // Aligns active match highlight and drives search scroll to the matched row inside the anchored turn.
  const appliedMatchJumpKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!primedSearch || !searchOpen) return;
    const targetLoaded = rows.some((row) => row.turnId === primedSearch.turnId);
    if (!targetLoaded) return;
    const jumpKey = `${primedSearch.nonce}:${anchorNonce}`;
    if (appliedMatchJumpKeyRef.current === jumpKey) return;

    const preferredIdx = primedSearch.matchKind
      ? matches.findIndex(
          (match) =>
            rows[match.rowIndex]?.turnId === primedSearch.turnId &&
            rows[match.rowIndex]?.kind === primedSearch.matchKind,
        )
      : -1;
    const matchIdx =
      preferredIdx >= 0
        ? preferredIdx
        : matches.findIndex(
            (match) => rows[match.rowIndex]?.turnId === primedSearch.turnId,
          );
    if (matchIdx >= 0) {
      appliedMatchJumpKeyRef.current = jumpKey;
      setActiveMatchIndex(matchIdx);
      setSearchJumpNonce((value) => value + 1);
    }
  }, [anchorNonce, matches, primedSearch, rows, searchOpen]);

  // Steps to the next or previous search hit and drives virtualizer scrolling.
  const stepSearch = useCallback(
    (direction: 1 | -1) => {
      if (matches.length === 0) return;
      setActiveMatchIndex((prev) => {
        const normalized = prev >= 0 && prev < matches.length ? prev : 0;
        return stepSearchMatchIndex(normalized, matches.length, direction);
      });
      setSearchJumpNonce((value) => value + 1);
    },
    [matches.length],
  );

  // Updates search query and jumps to the first match when non-empty.
  const handleSearchQueryChange = useCallback((nextQuery: string) => {
    setSearchQuery(nextQuery);
    setActiveMatchIndex(0);
    if (nextQuery.trim().length > 0) {
      setSearchJumpNonce((value) => value + 1);
    }
  }, []);

  // Registers scoped Mod+F shortcut while yielding to focused CodeMirror 6 editors.
  useShortcut(
    "find-in-thread",
    (event) => {
      if (isTargetInsideCodeEditor(event.target)) {
        return false;
      }
      openSearch();
      return true;
    },
    { scope: "thread", allowWhenModalOpen: false },
  );

  // Registers scoped Escape handling: closes in-thread search first, otherwise stops an active interruptible turn.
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
    { scope: "thread", allowWhenModalOpen: false },
  );

  return {
    searchOpen,
    searchFocusNonce,
    primedSearch: primedSearch as PrimedThreadSearch | null,
    searchQuery,
    matches,
    effectiveActiveMatchIndex,
    searchJumpNonce,
    closeSearch,
    stepSearch,
    handleSearchQueryChange,
  };
}
