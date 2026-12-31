/**
 * Coordinates non-destructive CSS Custom Highlight painting across mounted Markdown segments
 * (including async Shiki token updates and newly expanded work folds) and forwards Mod+F jump
 * requests to `TimelineViewportController`.
 */

import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type ActiveMarkdownFindTarget,
  applyMarkdownFindHighlights,
  clearMarkdownFindHighlights,
} from "@/components/markdown";
import type { TurnContentSegment } from "@/features/threads/turn/turnWorkModel";
import { projectAssistantCodeComments } from "@/lib/code-comments";
import {
  TIMELINE_ROW_KEY_ATTR,
  TIMELINE_SEARCH_TARGET_ATTR,
} from "./timelineDomPort";
import type { TimelineRow, TimelineSearchMatch } from "./timelineModel";
import type { TimelineViewportController } from "./timelineViewportController";

export interface TimelineActiveMarkdownFindTarget
  extends ActiveMarkdownFindTarget {
  rowKey: string;
  targetId: string | null;
}

interface UseTimelineSearchSyncParams {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  controller: TimelineViewportController;
  frozenCount: number;
  rows: readonly TimelineRow[];
  liveTailCount: number;
  virtualWindowKey: string;
  searchQuery: string;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
  jumpNonce: number;
}

// Finds the visible Markdown text matching `timelineModel.ts` offset coordinates for an assistant_text segment.
function findAssistantTextSegment(
  segments: readonly TurnContentSegment[],
  targetId: string,
): string | null {
  for (const segment of segments) {
    if (segment.kind === "assistant_text" && segment.id === targetId) {
      return projectAssistantCodeComments(segment.text, { streaming: false })
        .visibleText;
    }
  }
  return null;
}

// Builds the active Markdown highlight target with ordinal occurrence and raw source context for DOM alignment.
export function buildActiveMarkdownFindTarget(
  rows: readonly TimelineRow[],
  matches: readonly TimelineSearchMatch[],
  activeMatchIndex: number,
): TimelineActiveMarkdownFindTarget | null {
  const activeMatch =
    activeMatchIndex >= 0 ? matches[activeMatchIndex] : undefined;
  if (activeMatch?.targetKind !== "assistant_text") {
    return null;
  }

  let occurrenceInTarget = 0;
  let totalSourceMatchesInTarget = 0;
  for (const match of matches) {
    if (
      match.rowKey !== activeMatch.rowKey ||
      match.targetKind !== activeMatch.targetKind ||
      match.targetId !== activeMatch.targetId
    ) {
      continue;
    }
    if (match.matchIndex < activeMatch.matchIndex) {
      occurrenceInTarget += 1;
    }
    totalSourceMatchesInTarget += 1;
  }

  let sourceText: string | null = null;
  const row = rows[activeMatch.rowIndex];
  if (row && activeMatch.targetId) {
    sourceText =
      (row.presentation.workFold
        ? findAssistantTextSegment(
            row.presentation.workFold.segments,
            activeMatch.targetId,
          )
        : null) ??
      findAssistantTextSegment(row.presentation.segments, activeMatch.targetId);
  }

  return {
    rowKey: activeMatch.rowKey,
    targetId: activeMatch.targetId,
    occurrenceInTarget,
    totalSourceMatchesInTarget,
    sourceContext:
      sourceText !== null
        ? {
            text: sourceText,
            start: activeMatch.start,
            end: activeMatch.end,
          }
        : undefined,
  };
}

// Checks whether a Markdown root element belongs to the active search match row and target segment.
function isMatchingMarkdownRoot(
  root: Element,
  activeTarget: TimelineActiveMarkdownFindTarget,
): boolean {
  const rowHost = root.closest(`[${TIMELINE_ROW_KEY_ATTR}]`);
  if (rowHost?.getAttribute(TIMELINE_ROW_KEY_ATTR) !== activeTarget.rowKey) {
    return false;
  }
  if (activeTarget.targetId === null) return true;
  const targetHost = root.closest(`[${TIMELINE_SEARCH_TARGET_ATTR}]`);
  return (
    targetHost?.getAttribute(TIMELINE_SEARCH_TARGET_ATTR) ===
    activeTarget.targetId
  );
}

// Re-applies CSS Custom Highlights when async Shiki highlighting or expanded work folds mutate mounted DOM during active search.
function useMarkdownMutationRehighlight(
  hasSearchQuery: boolean,
  scrollContainerRef: RefObject<HTMLDivElement | null>,
  syncHighlightsNow: () => void,
) {
  const mutationFrameRef = useRef<number | null>(null);

  useEffect(() => {
    const node = scrollContainerRef.current;
    if (!hasSearchQuery || !node || typeof MutationObserver === "undefined") {
      return;
    }
    const observer = new MutationObserver(() => {
      if (mutationFrameRef.current !== null) return;
      mutationFrameRef.current = requestAnimationFrame(() => {
        mutationFrameRef.current = null;
        syncHighlightsNow();
      });
    });
    observer.observe(node, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      observer.disconnect();
      if (mutationFrameRef.current !== null) {
        cancelAnimationFrame(mutationFrameRef.current);
        mutationFrameRef.current = null;
      }
    };
  }, [hasSearchQuery, scrollContainerRef, syncHighlightsNow]);
}

// Drives Mod+F highlight painting on mounted Markdown DOM and forwards search jumps to the headless controller.
export function useTimelineSearchSync({
  scrollContainerRef,
  controller,
  frozenCount,
  rows,
  liveTailCount,
  virtualWindowKey,
  searchQuery,
  matches,
  activeMatchIndex,
  jumpNonce,
}: UseTimelineSearchSyncParams): {
  showMarkdownFallbackRing: boolean;
  syncHighlightsNow: () => void;
} {
  const [showMarkdownFallbackRing, setShowMarkdownFallbackRing] =
    useState(false);

  const latestRef = useRef({
    rows,
    matches,
    activeMatchIndex,
    frozenCount,
    searchQuery,
  });
  const lastAppliedJumpNonceRef = useRef(0);
  latestRef.current = {
    rows,
    matches,
    activeMatchIndex,
    frozenCount,
    searchQuery,
  };

  // Repaints CSS Custom Highlights from the latest mounted Markdown DOM and updates fallback ring state.
  const syncHighlightsNow = useCallback(() => {
    const latest = latestRef.current;
    const trimmed = latest.searchQuery.trim();
    if (trimmed.length === 0) {
      clearMarkdownFindHighlights();
      setShowMarkdownFallbackRing(false);
      return;
    }

    const activeTarget = buildActiveMarkdownFindTarget(
      latest.rows,
      latest.matches,
      latest.activeMatchIndex,
    );

    const result = applyMarkdownFindHighlights(
      scrollContainerRef.current,
      trimmed,
      activeTarget,
      activeTarget
        ? (root) => isMatchingMarkdownRoot(root, activeTarget)
        : undefined,
    );
    const needsFallback =
      !result.supported || (activeTarget !== null && !result.activeHighlighted);
    setShowMarkdownFallbackRing(needsFallback);
  }, [scrollContainerRef]);

  // Clears document CSS highlights on unmount.
  useEffect(() => clearMarkdownFindHighlights, []);

  // Resets applied jump nonce on controller swap or unmount (including React StrictMode remounts).
  useEffect(() => {
    void controller;
    return () => {
      lastAppliedJumpNonceRef.current = 0;
    };
  }, [controller]);

  // Delegates Mod+F jump choreography (disclosure expand, frozen/live-tail scroll, target centering) to the controller.
  useEffect(() => {
    if (searchQuery.trim().length === 0) {
      lastAppliedJumpNonceRef.current = 0;
      controller.jumpToSearchMatch({
        match: undefined,
        frozenCount: latestRef.current.frozenCount,
      });
      return;
    }
    if (jumpNonce === 0 || jumpNonce === lastAppliedJumpNonceRef.current)
      return;
    lastAppliedJumpNonceRef.current = jumpNonce;
    const latest = latestRef.current;
    const activeMatch =
      latest.activeMatchIndex >= 0
        ? latest.matches[latest.activeMatchIndex]
        : undefined;
    controller.jumpToSearchMatch({
      match: activeMatch,
      frozenCount: latest.frozenCount,
    });
  }, [controller, jumpNonce, searchQuery]);

  // Synchronously clears queued jumps when query empties and repaints CSS highlights.
  useLayoutEffect(() => {
    void activeMatchIndex;
    void liveTailCount;
    void matches;
    void rows;
    void virtualWindowKey;
    if (searchQuery.trim().length === 0) {
      lastAppliedJumpNonceRef.current = 0;
      controller.jumpToSearchMatch({
        match: undefined,
        frozenCount: latestRef.current.frozenCount,
      });
    }
    syncHighlightsNow();
  }, [
    activeMatchIndex,
    controller,
    liveTailCount,
    matches,
    rows,
    searchQuery,
    syncHighlightsNow,
    virtualWindowKey,
  ]);

  useMarkdownMutationRehighlight(
    searchQuery.trim().length > 0,
    scrollContainerRef,
    syncHighlightsNow,
  );

  return { showMarkdownFallbackRing, syncHighlightsNow };
}
