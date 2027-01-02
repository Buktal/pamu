/**
 * Shared zoom and pointer-pan state hook for image lightbox and fullscreen Mermaid diagram dialogs.
 * Enforces bounded magnification (25%–400%), smooth wheel zooming, and pointer-captured dragging.
 */
import { clamp } from "es-toolkit";
import {
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { NaturalImageSize } from "./annotationGeometry";

export const MIN_LIGHTBOX_ZOOM = 0.25;
export const MAX_LIGHTBOX_ZOOM = 4;
const ZOOM_STEP = 0.25;

interface ImagePanOffset {
  x: number;
  y: number;
}

interface UseImageZoomPanOptions {
  resetKey: string | boolean | null;
  minScale?: number;
  maxScale?: number;
}

// Tracks pointer-captured translation offsets while the viewport is zoomed beyond 100%.
function usePointerPan(scale: number, resetKey: string | boolean | null) {
  const [offset, setOffset] = useState<ImagePanOffset>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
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
      setOffset({
        x: drag.originX + (event.clientX - drag.startX),
        y: drag.originY + (event.clientY - drag.startY),
      });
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
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
  };
}

// Manages bounded zoom scaling, pointer-captured drag panning, and automatic reset across open/src changes.
export function useImageZoomPan({
  resetKey,
  minScale = MIN_LIGHTBOX_ZOOM,
  maxScale = MAX_LIGHTBOX_ZOOM,
}: UseImageZoomPanOptions) {
  const [scale, setScale] = useState(1);
  const pan = usePointerPan(scale, resetKey);

  useEffect(() => {
    void resetKey;
    setScale(1);
  }, [resetKey]);

  const applyScale = useCallback(
    (nextRaw: number) => {
      const next = clamp(Math.round(nextRaw * 100) / 100, minScale, maxScale);
      setScale(next);
      if (next <= 1) pan.resetOffset();
    },
    [maxScale, minScale, pan.resetOffset],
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

  return {
    scale,
    offset: pan.offset,
    dragging: pan.dragging,
    zoomPercent: Math.round(scale * 100),
    zoomIn,
    zoomOut,
    resetZoom,
    toggleDoubleClickZoom,
    handleWheel,
    handlePointerDown: pan.handlePointerDown,
    handlePointerMove: pan.handlePointerMove,
    handlePointerUp: pan.handlePointerUp,
  };
}

// Extracts natural pixel dimensions from an already-complete image node, or null when not ready.
function readCompletedImageSize(
  img: HTMLImageElement | null,
): NaturalImageSize | null {
  if (img?.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
    return { width: img.naturalWidth, height: img.naturalHeight };
  }
  return null;
}

// Tracks natural image dimensions across both cached synchronous mounts and async `onLoad` completions.
export function useLightboxImageDimensions(
  open: boolean,
  src: string | null,
  imgRef: RefObject<HTMLImageElement | null>,
) {
  const [dims, setDims] = useState<NaturalImageSize | null>(null);

  const syncFromNode = useCallback((node: HTMLImageElement | null) => {
    const next = readCompletedImageSize(node);
    if (!next) return;
    setDims((prev) =>
      prev && prev.width === next.width && prev.height === next.height
        ? prev
        : next,
    );
  }, []);

  useEffect(() => {
    if (!open || !src) {
      setDims(null);
      return;
    }
    const ready = readCompletedImageSize(imgRef.current);
    setDims(ready);
  }, [imgRef, open, src]);

  const bindImageRef = useCallback(
    (node: HTMLImageElement | null) => {
      imgRef.current = node;
      syncFromNode(node);
    },
    [imgRef, syncFromNode],
  );

  const handleImageLoad = useCallback((node: HTMLImageElement) => {
    if (node.naturalWidth > 0 && node.naturalHeight > 0) {
      setDims({ width: node.naturalWidth, height: node.naturalHeight });
    }
  }, []);

  return { dims, bindImageRef, handleImageLoad };
}
