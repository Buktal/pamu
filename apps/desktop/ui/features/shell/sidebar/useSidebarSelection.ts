/**
 * Manages sidebar multi-select state: selection mode toggle, click and Shift-range
 * selection across visible filtered thread IDs, select-all/clear, and Escape exit.
 */

import { useCallback, useEffect, useMemo, useState } from "react";

export interface UseSidebarSelectionResult {
  selectionMode: boolean;
  selectedThreadIds: ReadonlySet<string>;
  selectedCount: number;
  allVisibleSelected: boolean;
  toggleSelectionMode: () => void;
  exitSelectionMode: () => void;
  toggleThreadSelection: (threadId: string, shiftKey?: boolean) => void;
  toggleSelectAllVisible: () => void;
  clearSelection: () => void;
}

// Tracks multi-selected sidebar threads scoped to the currently visible filtered thread IDs.
export function useSidebarSelection(
  visibleThreadIds: readonly string[],
  options?: { escapeDisabled?: boolean },
): UseSidebarSelectionResult {
  const [selectionMode, setSelectionMode] = useState(false);
  const [rawSelectedIds, setRawSelectedIds] = useState<string[]>([]);
  const [anchorId, setAnchorId] = useState<string | null>(null);

  const visibleIdSet = useMemo(
    () => new Set(visibleThreadIds),
    [visibleThreadIds],
  );

  // Project selection strictly onto currently visible filtered rows so hidden items are never mutated.
  const selectedThreadIds = useMemo(() => {
    if (!selectionMode || rawSelectedIds.length === 0) {
      return new Set<string>();
    }
    const next = new Set<string>();
    for (const id of rawSelectedIds) {
      if (visibleIdSet.has(id)) {
        next.add(id);
      }
    }
    return next;
  }, [rawSelectedIds, selectionMode, visibleIdSet]);

  const exitSelectionMode = useCallback(() => {
    setSelectionMode(false);
    setRawSelectedIds([]);
    setAnchorId(null);
  }, []);

  const toggleSelectionMode = useCallback(() => {
    setSelectionMode((prev) => {
      if (prev) {
        setRawSelectedIds([]);
        setAnchorId(null);
        return false;
      }
      return true;
    });
  }, []);

  const clearSelection = useCallback(() => {
    setRawSelectedIds([]);
    setAnchorId(null);
  }, []);

  const toggleThreadSelection = useCallback(
    (threadId: string, shiftKey = false) => {
      if (!visibleIdSet.has(threadId)) return;
      if (shiftKey && anchorId !== null) {
        const anchorIndex = visibleThreadIds.indexOf(anchorId);
        const targetIndex = visibleThreadIds.indexOf(threadId);
        if (anchorIndex >= 0 && targetIndex >= 0) {
          const start = Math.min(anchorIndex, targetIndex);
          const end = Math.max(anchorIndex, targetIndex);
          const rangeIds = visibleThreadIds.slice(start, end + 1);
          setRawSelectedIds((prev) => {
            const next = new Set(prev.filter((id) => visibleIdSet.has(id)));
            for (const id of rangeIds) {
              next.add(id);
            }
            return Array.from(next);
          });
          setAnchorId(threadId);
          return;
        }
      }
      setRawSelectedIds((prev) => {
        const next = new Set(prev.filter((id) => visibleIdSet.has(id)));
        if (next.has(threadId)) {
          next.delete(threadId);
        } else {
          next.add(threadId);
        }
        return Array.from(next);
      });
      setAnchorId(threadId);
    },
    [anchorId, visibleIdSet, visibleThreadIds],
  );

  const allVisibleSelected =
    visibleThreadIds.length > 0 &&
    selectedThreadIds.size === visibleThreadIds.length;

  const toggleSelectAllVisible = useCallback(() => {
    if (visibleThreadIds.length === 0) return;
    if (allVisibleSelected) {
      setRawSelectedIds([]);
      setAnchorId(null);
    } else {
      setRawSelectedIds([...visibleThreadIds]);
      setAnchorId(visibleThreadIds[visibleThreadIds.length - 1] ?? null);
    }
  }, [allVisibleSelected, visibleThreadIds]);

  const escapeDisabled = options?.escapeDisabled ?? false;
  useEffect(() => {
    if (!selectionMode || escapeDisabled) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      exitSelectionMode();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [escapeDisabled, exitSelectionMode, selectionMode]);

  return {
    selectionMode,
    selectedThreadIds,
    selectedCount: selectedThreadIds.size,
    allVisibleSelected,
    toggleSelectionMode,
    exitSelectionMode,
    toggleThreadSelection,
    toggleSelectAllVisible,
    clearSelection,
  };
}
