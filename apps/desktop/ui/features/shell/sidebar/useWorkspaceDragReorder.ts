/**
 * Pointer-based vertical drag-and-drop controller for reordering sidebar workspace groups.
 * Uses Pointer Events instead of HTML5 DnD so reordering works reliably inside Tauri v2
 * WebViews without conflicting with native OS file drag-and-drop handlers.
 */
import { type RefObject, useEffect, useRef, useState } from "react";
import {
  reorderWorkspacesByDrop,
  type WorkspaceDropPosition,
} from "@/features/workspace/workspaceUtils";

const DRAG_ACTIVATION_THRESHOLD_PX = 5;

export interface WorkspaceDropIndicator {
  targetId: string;
  position: WorkspaceDropPosition;
}

interface PendingDragSession {
  pointerId: number;
  workspaceId: string;
  startY: number;
  active: boolean;
  indicator: WorkspaceDropIndicator | null;
}

// Resolves which workspace group and edge (`before`/`after`) the pointer is hovering over.
function resolveDropIndicator(
  container: HTMLElement,
  draggedId: string,
  clientY: number,
): WorkspaceDropIndicator | null {
  const nodes = container.querySelectorAll<HTMLElement>(
    "[data-workspace-group-id]",
  );
  for (const node of nodes) {
    const targetId = node.dataset.workspaceGroupId;
    if (!targetId) continue;
    const rect = node.getBoundingClientRect();
    if (clientY >= rect.top && clientY <= rect.bottom) {
      if (targetId === draggedId) return null;
      const midpoint = rect.top + rect.height / 2;
      return { targetId, position: clientY < midpoint ? "before" : "after" };
    }
  }
  const first = nodes.item(0);
  const last = nodes.item(nodes.length - 1);
  if (first && clientY < first.getBoundingClientRect().top) {
    const firstId = first.dataset.workspaceGroupId;
    return firstId && firstId !== draggedId
      ? { targetId: firstId, position: "before" }
      : null;
  }
  if (last && clientY > last.getBoundingClientRect().bottom) {
    const lastId = last.dataset.workspaceGroupId;
    return lastId && lastId !== draggedId
      ? { targetId: lastId, position: "after" }
      : null;
  }
  return null;
}

// Attaches pointer and keyboard listeners to track one vertical drag-reorder gesture on `container`.
function attachWorkspaceDragListeners(params: {
  container: HTMLElement;
  workspaceIdsRef: RefObject<readonly string[]>;
  onReorderRef: RefObject<(nextWorkspaceIds: string[]) => void>;
  setDraggingWorkspaceId: (id: string | null) => void;
  setDropIndicator: (
    updater: (
      current: WorkspaceDropIndicator | null,
    ) => WorkspaceDropIndicator | null,
  ) => void;
}): () => void {
  const {
    container,
    workspaceIdsRef,
    onReorderRef,
    setDraggingWorkspaceId,
    setDropIndicator,
  } = params;
  let session: PendingDragSession | null = null;
  let suppressNextClick = false;

  const clearSession = () => {
    session = null;
    setDraggingWorkspaceId(null);
    setDropIndicator(() => null);
  };

  const handlePointerMove = (event: PointerEvent) => {
    if (!session || event.pointerId !== session.pointerId) return;
    if (!session.active) {
      if (
        Math.abs(event.clientY - session.startY) < DRAG_ACTIVATION_THRESHOLD_PX
      ) {
        return;
      }
      session.active = true;
      setDraggingWorkspaceId(session.workspaceId);
    }
    const next = resolveDropIndicator(
      container,
      session.workspaceId,
      event.clientY,
    );
    session.indicator = next;
    setDropIndicator((cur) =>
      cur?.targetId === next?.targetId && cur?.position === next?.position
        ? cur
        : next,
    );
  };

  const handlePointerUp = (event: PointerEvent) => {
    if (!session || event.pointerId !== session.pointerId) return;
    const completed = session;
    clearSession();
    if (!completed.active) return;
    suppressNextClick = true;
    window.setTimeout(() => {
      suppressNextClick = false;
    }, 0);
    if (!completed.indicator) return;
    const nextIds = reorderWorkspacesByDrop(
      workspaceIdsRef.current,
      completed.workspaceId,
      completed.indicator.targetId,
      completed.indicator.position,
    );
    if (nextIds) onReorderRef.current(nextIds);
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && session?.active) clearSession();
  };

  const handlePointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || workspaceIdsRef.current.length < 2) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (!target || target.closest("[data-workspace-action-control]")) return;
    const handle = target.closest<HTMLElement>("[data-workspace-drag-handle]");
    const workspaceId = handle?.dataset.workspaceDragHandle;
    if (!workspaceId) return;
    session = {
      pointerId: event.pointerId,
      workspaceId,
      startY: event.clientY,
      active: false,
      indicator: null,
    };
  };

  const handleClickCapture = (event: MouseEvent) => {
    if (!suppressNextClick) return;
    suppressNextClick = false;
    event.preventDefault();
    event.stopPropagation();
  };

  container.addEventListener("pointerdown", handlePointerDown);
  container.addEventListener("click", handleClickCapture, true);
  window.addEventListener("pointermove", handlePointerMove);
  window.addEventListener("pointerup", handlePointerUp);
  window.addEventListener("pointercancel", clearSession);
  window.addEventListener("keydown", handleKeyDown);
  return () => {
    container.removeEventListener("pointerdown", handlePointerDown);
    container.removeEventListener("click", handleClickCapture, true);
    window.removeEventListener("pointermove", handlePointerMove);
    window.removeEventListener("pointerup", handlePointerUp);
    window.removeEventListener("pointercancel", clearSession);
    window.removeEventListener("keydown", handleKeyDown);
  };
}

// Manages pointer drag-and-drop state on a sidebar workspace list container and commits reorders on release.
export function useWorkspaceDragReorder(params: {
  containerRef: RefObject<HTMLDivElement | null>;
  workspaceIds: readonly string[];
  onReorder: (nextWorkspaceIds: string[]) => void;
}): {
  draggingWorkspaceId: string | null;
  dropIndicator: WorkspaceDropIndicator | null;
} {
  const { containerRef, workspaceIds, onReorder } = params;
  const [draggingWorkspaceId, setDraggingWorkspaceId] = useState<string | null>(
    null,
  );
  const [dropIndicator, setDropIndicator] =
    useState<WorkspaceDropIndicator | null>(null);
  const workspaceIdsRef = useRef(workspaceIds);
  workspaceIdsRef.current = workspaceIds;
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    return attachWorkspaceDragListeners({
      container,
      workspaceIdsRef,
      onReorderRef,
      setDraggingWorkspaceId,
      setDropIndicator,
    });
  }, [containerRef]);

  return { draggingWorkspaceId, dropIndicator };
}
