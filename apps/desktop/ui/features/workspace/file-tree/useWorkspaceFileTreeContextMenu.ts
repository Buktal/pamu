/**
 * Hook managing the hoisted workspace file tree context menu state, virtualized row anchoring
 * for keyboard activation (`Shift+F10` / `ContextMenu`), pointer-coordinate reset, and predictable
 * focus restoration to the tree container on close.
 */

import type { WorkspaceDirectoryEntry } from "@pamu/contracts";
import {
  type ComponentProps,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { AppContextMenuContent } from "@/components/Overlays";
import type { FlattenedFileTreeRow, VirtualizedTreeRow } from "./fileTreeModel";

export type FileTreeContextMenuAnchor = ComponentProps<
  typeof AppContextMenuContent
>["anchor"];

export interface UseWorkspaceFileTreeContextMenuOptions {
  rows: readonly FlattenedFileTreeRow[];
  virtualRows: readonly VirtualizedTreeRow[];
  scrollRef: RefObject<HTMLDivElement | null>;
  scrollToIndex: (index: number) => void;
  onSelectPath: (relativePath: string) => void;
  onStartCreate?: (kind: "file" | "directory", parentDir?: string) => void;
  onStartRename?: (entry: WorkspaceDirectoryEntry) => void;
  onRequestTrash?: (entry: WorkspaceDirectoryEntry) => void;
}

// Finds the mounted tree row element matching `path` without CSS selector escaping issues.
function findTreeRowElement(
  container: HTMLDivElement | null,
  path: string,
): Element | null {
  if (!container || typeof container.querySelectorAll !== "function") {
    return null;
  }
  const candidates = container.querySelectorAll("[data-tree-row-path]");
  for (const element of candidates) {
    if (element.getAttribute("data-tree-row-path") === path) {
      return element;
    }
  }
  return null;
}

// Creates a virtual anchor pinned to a DOM bounding rect for Base UI positioning.
function createRectAnchor(rect: DOMRect): FileTreeContextMenuAnchor {
  return { getBoundingClientRect: () => rect };
}

// Resolves a virtual anchor from the active row rect, falling back to the tree container rect.
function resolveKeyboardMenuAnchor(
  container: HTMLDivElement | null,
  path: string,
): FileTreeContextMenuAnchor {
  const target = findTreeRowElement(container, path) ?? container;
  if (!target || typeof target.getBoundingClientRect !== "function") {
    return undefined;
  }
  return createRectAnchor(target.getBoundingClientRect());
}

// Wraps a menu action callback so focus restoration is suppressed when handing off to another control.
function wrapFocusHandoff<TArgs extends unknown[]>(
  callback: ((...args: TArgs) => void) | undefined,
  suppressRef: RefObject<boolean>,
): ((...args: TArgs) => void) | undefined {
  if (!callback) return undefined;
  return (...args: TArgs) => {
    suppressRef.current = true;
    callback(...args);
  };
}

// Manages context menu open state, keyboard row anchoring, and post-close tree focus restoration.
export function useWorkspaceFileTreeContextMenu({
  rows,
  virtualRows,
  scrollRef,
  scrollToIndex,
  onSelectPath,
  onStartCreate,
  onStartRename,
  onRequestTrash,
}: UseWorkspaceFileTreeContextMenuOptions) {
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [contextEntry, setContextEntry] =
    useState<WorkspaceDirectoryEntry | null>(null);
  const [contextMenuAnchor, setContextMenuAnchor] =
    useState<FileTreeContextMenuAnchor>(undefined);
  const suppressFocusRestoreRef = useRef(false);
  const pendingAnchorFrameRef = useRef<number | null>(null);

  const cancelPendingAnchorFrame = useCallback(() => {
    if (pendingAnchorFrameRef.current !== null) {
      cancelAnimationFrame(pendingAnchorFrameRef.current);
      pendingAnchorFrameRef.current = null;
    }
  }, []);

  useEffect(() => cancelPendingAnchorFrame, [cancelPendingAnchorFrame]);

  const handleOpenChange = useCallback(
    (open: boolean) => {
      setContextMenuOpen(open);
      if (open) return;
      cancelPendingAnchorFrame();
      setContextEntry(null);
      setContextMenuAnchor(undefined);
      const shouldRestoreFocus = !suppressFocusRestoreRef.current;
      suppressFocusRestoreRef.current = false;
      if (shouldRestoreFocus) {
        scrollRef.current?.focus({ preventScroll: true });
      }
    },
    [cancelPendingAnchorFrame, scrollRef],
  );

  const openRowPointerContextMenu = useCallback(
    (entry: WorkspaceDirectoryEntry) => {
      cancelPendingAnchorFrame();
      setContextMenuAnchor(undefined);
      setContextEntry(entry);
      setContextMenuOpen(true);
    },
    [cancelPendingAnchorFrame],
  );

  const openRootPointerContextMenu = useCallback(() => {
    cancelPendingAnchorFrame();
    setContextMenuAnchor(undefined);
    setContextEntry(null);
    if (onStartCreate) setContextMenuOpen(true);
  }, [cancelPendingAnchorFrame, onStartCreate]);

  const openKeyboardContextMenu = useCallback(
    (rowIndex: number, path: string) => {
      const targetRow = rows[rowIndex] ?? rows.find((r) => r.node.id === path);
      if (!targetRow) return;
      cancelPendingAnchorFrame();
      onSelectPath(path);
      const virtualIndex = virtualRows.findIndex(
        (item) => item.kind === "entry" && item.row.node.id === path,
      );
      const container = scrollRef.current;
      const previousScrollTop = container?.scrollTop ?? 0;
      if (virtualIndex !== -1) scrollToIndex(virtualIndex);
      const mountedRow = findTreeRowElement(container, path);
      if (mountedRow && (container?.scrollTop ?? 0) === previousScrollTop) {
        setContextMenuAnchor(
          createRectAnchor(mountedRow.getBoundingClientRect()),
        );
        setContextEntry(targetRow.node.entry);
        setContextMenuOpen(true);
        return;
      }
      pendingAnchorFrameRef.current = requestAnimationFrame(() => {
        pendingAnchorFrameRef.current = null;
        setContextMenuAnchor(
          resolveKeyboardMenuAnchor(scrollRef.current, path),
        );
        setContextEntry(targetRow.node.entry);
        setContextMenuOpen(true);
      });
    },
    [
      cancelPendingAnchorFrame,
      onSelectPath,
      rows,
      scrollRef,
      scrollToIndex,
      virtualRows,
    ],
  );

  return {
    contextMenuOpen,
    contextEntry,
    contextMenuAnchor,
    handleOpenChange,
    openRowPointerContextMenu,
    openRootPointerContextMenu,
    openKeyboardContextMenu,
    handleStartCreate: wrapFocusHandoff(onStartCreate, suppressFocusRestoreRef),
    handleStartRename: wrapFocusHandoff(onStartRename, suppressFocusRestoreRef),
    handleRequestTrash: wrapFocusHandoff(
      onRequestTrash,
      suppressFocusRestoreRef,
    ),
  };
}
