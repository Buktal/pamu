/**
 * Stateful hook for the upward searchable workspace selector popover inside `HomeHeaderControls`.
 * Keeps search filtering, keyboard navigation, and IME-safe focus management out of `.tsx`.
 */

import type { Workspace } from "@pamu/contracts";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";
import { isImeComposing } from "@/lib/shortcuts";

// Manages open state, query filtering, and keyboard selection for the Home workspace popover.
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

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      setQuery("");
      setActiveIndex(0);
      queueMicrotask(() => inputRef.current?.focus());
    }
  };

  const handleSelect = (workspaceId: string) => {
    onSelectWorkspace(workspaceId);
    setOpen(false);
    setQuery("");
  };

  const handleSearchChange = (nextQuery: string) => {
    setQuery(nextQuery);
    setActiveIndex(0);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "ArrowDown" && filteredWorkspaces.length > 0) {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % filteredWorkspaces.length);
    } else if (event.key === "ArrowUp" && filteredWorkspaces.length > 0) {
      event.preventDefault();
      setActiveIndex(
        (prev) =>
          (prev - 1 + filteredWorkspaces.length) % filteredWorkspaces.length,
      );
    } else if (
      event.key === "Enter" &&
      !event.repeat &&
      clampedIndex >= 0 &&
      filteredWorkspaces[clampedIndex]
    ) {
      event.preventDefault();
      handleSelect(filteredWorkspaces[clampedIndex].id);
    } else if (event.key === "Escape" && query.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
      setActiveIndex(0);
    }
  };

  return {
    open,
    query,
    filteredWorkspaces,
    clampedIndex,
    inputRef,
    handleOpenChange,
    handleSelect,
    handleSearchChange,
    handleKeyDown,
    setActiveIndex,
  };
}
