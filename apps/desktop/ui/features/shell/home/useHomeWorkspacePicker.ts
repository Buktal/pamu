/**
 * Stateful hook for the upward searchable workspace selector popover inside `HomeHeaderControls`.
 * Keeps search filtering, keyboard navigation, and IME-safe focus management out of `.tsx`.
 */

import type { Workspace } from "@pamu/contracts";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  useComboboxKeyboard,
  useSearchableComboboxAria,
} from "@/components/searchable-combobox";

// Manages open state, query filtering, ARIA combobox state, and keyboard selection for the Home workspace popover.
export function useHomeWorkspacePicker(params: {
  workspaces: readonly Workspace[];
  onSelectWorkspace: (workspaceId: string) => void;
}) {
  const { workspaces, onSelectWorkspace } = params;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const filteredWorkspaces = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return workspaces;
    return workspaces.filter(
      (ws) =>
        ws.name.toLowerCase().includes(needle) ||
        ws.path.toLowerCase().includes(needle),
    );
  }, [query, workspaces]);

  const clampedIndex =
    filteredWorkspaces.length === 0
      ? -1
      : Math.min(Math.max(activeIndex, 0), filteredWorkspaces.length - 1);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      setQuery("");
      setActiveIndex(0);
      queueMicrotask(() => inputRef.current?.focus());
    }
  }, []);

  const handleSelect = useCallback(
    (workspaceId: string) => {
      onSelectWorkspace(workspaceId);
      setOpen(false);
      setQuery("");
    },
    [onSelectWorkspace],
  );

  const handleSearchChange = useCallback((nextQuery: string) => {
    setQuery(nextQuery);
    setActiveIndex(0);
  }, []);

  const handleSelectIndex = useCallback(
    (index: number) => {
      const workspace = filteredWorkspaces[index];
      if (workspace) {
        handleSelect(workspace.id);
      }
    },
    [filteredWorkspaces, handleSelect],
  );

  const handleClearQuery = useCallback(() => {
    setQuery("");
    setActiveIndex(0);
  }, []);

  const aria = useSearchableComboboxAria({
    open,
    itemCount: filteredWorkspaces.length,
    activeIndex: clampedIndex,
  });

  const keyboard = useComboboxKeyboard({
    itemCount: filteredWorkspaces.length,
    activeIndex: clampedIndex,
    query,
    onActiveIndexChange: setActiveIndex,
    onSelectIndex: handleSelectIndex,
    onClearQuery: handleClearQuery,
  });

  return {
    open,
    query,
    filteredWorkspaces,
    clampedIndex,
    inputRef,
    aria,
    handleOpenChange,
    handleSelect,
    handleSearchChange,
    handleKeyDown: keyboard.handleKeyDown,
    handleCompositionStart: keyboard.handleCompositionStart,
    handleCompositionEnd: keyboard.handleCompositionEnd,
    setActiveIndex,
  };
}
