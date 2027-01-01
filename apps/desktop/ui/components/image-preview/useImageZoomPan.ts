/**
 * Shared zoom and pan state hook for image lightbox and fullscreen Mermaid diagram dialogs.
 * Enforces bounded magnification (25%–400%), smooth wheel zooming, pointer-captured dragging,
 * clamped programmatic/keyboard panning, and viewport keyboard shortcut resolution.
 */
import { clamp } from "es-toolkit";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { isImeComposing } from "@/lib/shortcuts";

export const MIN_LIGHTBOX_ZOOM = 0.25;
export const MAX_LIGHTBOX_ZOOM = 4;
const ZOOM_STEP = 0.25;
export const PAN_STEP = 48;
export const PAN_STEP_COARSE = 160;

export interface ImagePanOffset {
  x: number;
  y: number;
}

export interface ViewportPanBounds {
  viewportWidth: number;
  viewportHeight: number;
  contentWidth: number;
  contentHeight: number;
}

export type ViewportPanAction =
  { type: "pan"; dx: number; dy: number } | { type: "reset" };

interface UseImageZoomPanOptions {
  resetKey: string | boolean | null;
  minScale?: number;
  maxScale?: number;
  getBounds?: (scale: number) => ViewportPanBounds | null;
}

// Measures viewport and unscaled content dimensions on demand from DOM elements.
export function measureViewportBounds(
  viewportEl: HTMLElement | null,
  contentEl: HTMLElement | null,
  scale: number,
): ViewportPanBounds | null {
  if (!viewportEl || !contentEl) return null;
  const viewportRect = viewportEl.getBoundingClientRect();
  const contentRect = contentEl.getBoundingClientRect();
  const contentWidth =
    contentEl.offsetWidth > 0
      ? contentEl.offsetWidth
      : scale > 0
        ? contentRect.width / scale
        : contentRect.width;
  const contentHeight =
    contentEl.offsetHeight > 0
      ? contentEl.offsetHeight
      : scale > 0
        ? contentRect.height / scale
        : contentRect.height;
  return {
    viewportWidth: viewportRect.width,
    viewportHeight: viewportRect.height,
    contentWidth,
    contentHeight,
  };
}

// Computes the symmetric maximum translation magnitude along each axis for the given scale and bounds.
export function computeMaxPanOffset(
  scale: number,
  bounds: ViewportPanBounds | null,
): ImagePanOffset | null {
  if (
    scale <= 1 ||
    !bounds ||
    bounds.viewportWidth <= 0 ||
    bounds.viewportHeight <= 0 ||
    bounds.contentWidth <= 0 ||
    bounds.contentHeight <= 0
  ) {
    return null;
  }
  const scaledWidth = bounds.contentWidth * scale;
  const scaledHeight = bounds.contentHeight * scale;
  return {
    x: Math.abs(scaledWidth - bounds.viewportWidth) / 2,
    y: Math.abs(scaledHeight - bounds.viewportHeight) / 2,
  };
}

// Clamps a translation offset against scaled viewport bounds so content cannot be pushed off-screen.
export function clampPanOffset(
  offset: ImagePanOffset,
  scale: number,
  bounds: ViewportPanBounds | null,
): ImagePanOffset {
  if (scale <= 1) return { x: 0, y: 0 };
  const max = computeMaxPanOffset(scale, bounds);
  if (!max) return offset;
  return {
    x: clamp(offset.x, -max.x, max.x),
    y: clamp(offset.y, -max.y, max.y),
  };
}

// Resolves a viewport keydown event into a directional pan or recenter action, suppressing editable and alertdialog contexts.
export function resolveViewportPanAction(
  event: Pick<
    ReactKeyboardEvent<HTMLElement>,
    | "key"
    | "shiftKey"
    | "metaKey"
    | "ctrlKey"
    | "altKey"
    | "defaultPrevented"
    | "target"
    | "nativeEvent"
  >,
): ViewportPanAction | null {
  if (event.defaultPrevented) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  if (isImeComposing(event.nativeEvent)) return null;
  const target = event.target;
  if (
    typeof Element !== "undefined" &&
    target instanceof Element &&
    target.closest(
      'input, textarea, [contenteditable="true"], [role="alertdialog"]',
    )
  ) {
    return null;
  }
  if (event.key === "Home" || event.key === "0") {
    return { type: "reset" };
  }
  const step = event.shiftKey ? PAN_STEP_COARSE : PAN_STEP;
  switch (event.key) {
    case "ArrowUp":
      return { type: "pan", dx: 0, dy: step };
    case "ArrowDown":
      return { type: "pan", dx: 0, dy: -step };
    case "ArrowLeft":
      return { type: "pan", dx: step, dy: 0 };
    case "ArrowRight":
      return { type: "pan", dx: -step, dy: 0 };
    default:
      return null;
  }
}

// Tracks bounded pointer-drag and programmatic translation offsets while zoomed beyond 100%.
function usePointerPan(
  scale: number,
  resetKey: string | boolean | null,
  getBounds?: (scale: number) => ViewportPanBounds | null,
) {
  const [offset, setOffset] = useState<ImagePanOffset>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const getBoundsRef = useRef(getBounds);
  getBoundsRef.current = getBounds;
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);

  const resetOffset = useCallback(() => {
    setOffset({ x: 0, y: 0 });
    setDragging(false);
    dragRef.current = null;
  }, []);

  const clampForScale = useCallback(
    (nextScale: number) => {
      if (nextScale <= 1) {
        resetOffset();
        return;
      }
      const bounds = getBoundsRef.current?.(nextScale) ?? null;
      setOffset((prev) => clampPanOffset(prev, nextScale, bounds));
    },
    [resetOffset],
  );

  const panBy = useCallback((dx: number, dy: number) => {
    const currentScale = scaleRef.current;
    if (currentScale <= 1) return;
    const bounds = getBoundsRef.current?.(currentScale) ?? null;
    setOffset((prev) =>
      clampPanOffset({ x: prev.x + dx, y: prev.y + dy }, currentScale, bounds),
    );
  }, []);

  useEffect(() => {
    void resetKey;
    resetOffset();
  }, [resetKey, resetOffset]);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0 || scale <= 1) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: offset.x,
        originY: offset.y,
      };
      setDragging(true);
    },
    [offset.x, offset.y, scale],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const currentScale = scaleRef.current;
      const bounds = getBoundsRef.current?.(currentScale) ?? null;
      setOffset(
        clampPanOffset(
          {
            x: drag.originX + (event.clientX - drag.startX),
            y: drag.originY + (event.clientY - drag.startY),
          },
          currentScale,
          bounds,
        ),
      );
    },
    [],
  );

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (dragRef.current?.pointerId === event.pointerId) {
        dragRef.current = null;
        setDragging(false);
      }
    },
    [],
  );

  return {
    offset,
    dragging,
    resetOffset,
    clampForScale,
    panBy,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
  };
}

// Manages bounded zoom scaling, pointer-captured drag panning, clamped directional panning, and automatic reset across open/src changes.
export function useImageZoomPan({
  resetKey,
  minScale = MIN_LIGHTBOX_ZOOM,
  maxScale = MAX_LIGHTBOX_ZOOM,
  getBounds,
}: UseImageZoomPanOptions) {
  const [scale, setScale] = useState(1);
  const pan = usePointerPan(scale, resetKey, getBounds);

  useEffect(() => {
    void resetKey;
    setScale(1);
  }, [resetKey]);

  const applyScale = useCallback(
    (nextRaw: number) => {
      const next = clamp(Math.round(nextRaw * 100) / 100, minScale, maxScale);
      setScale(next);
      pan.clampForScale(next);
    },
    [maxScale, minScale, pan.clampForScale],
  );

  const zoomIn = useCallback(
    () => applyScale(scale + ZOOM_STEP),
    [applyScale, scale],
  );
  const zoomOut = useCallback(
    () => applyScale(scale - ZOOM_STEP),
    [applyScale, scale],
  );
  const resetZoom = useCallback(() => {
    setScale(1);
    pan.resetOffset();
  }, [pan.resetOffset]);
  const toggleDoubleClickZoom = useCallback(
    () => (scale > 1.05 ? resetZoom() : applyScale(2)),
    [applyScale, resetZoom, scale],
  );
  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLElement>) => {
      if (
        !event.ctrlKey &&
        !event.metaKey &&
        scale <= 1 &&
        Math.abs(event.deltaY) < 4
      ) {
        return;
      }
      event.preventDefault();
      applyScale(scale * (event.deltaY < 0 ? 1.15 : 1 / 1.15));
    },
    [applyScale, scale],
  );
  const clampCurrentOffset = useCallback(() => {
    pan.clampForScale(scale);
  }, [pan.clampForScale, scale]);

  return {
    scale,
    offset: pan.offset,
    dragging: pan.dragging,
    zoomPercent: Math.round(scale * 100),
    zoomIn,
    zoomOut,
    resetZoom,
    panBy: pan.panBy,
    resetPan: pan.resetOffset,
    clampCurrentOffset,
    toggleDoubleClickZoom,
    handleWheel,
    handlePointerDown: pan.handlePointerDown,
    handlePointerMove: pan.handlePointerMove,
    handlePointerUp: pan.handlePointerUp,
  };
}
