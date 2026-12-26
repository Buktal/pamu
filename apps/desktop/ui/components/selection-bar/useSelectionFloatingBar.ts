/**
 * Headless listener hook tracking a single non-collapsed text selection inside `rootRef`
 * and computing viewport-clamped above/below anchor coordinates via `ResizeObserver`.
 */
import { type RefObject, useEffect, useLayoutEffect, useState } from "react";
import {
  type InspectedTextSelection,
  inspectContainerTextSelection,
} from "@/lib/selection-quotes";

export interface UseSelectionFloatingBarOptions {
  rootRef: RefObject<HTMLElement | null>;
  enabled: boolean;
}

export interface SelectionFloatingBarState {
  selection: InspectedTextSelection | null;
  dismiss: () => void;
}

// Tracks live text selections inside `rootRef` and clears on Escape, outside scroll, or collapse.
export function useSelectionFloatingBar({
  rootRef,
  enabled,
}: UseSelectionFloatingBarOptions): SelectionFloatingBarState {
  const [selection, setSelection] = useState<InspectedTextSelection | null>(
    null,
  );

  useEffect(() => {
    if (!enabled) {
      setSelection(null);
      return;
    }

    let rafId = 0;
    const sync = () => {
      rafId = 0;
      setSelection(inspectContainerTextSelection(rootRef.current));
    };
    const scheduleSync = () => {
      if (rafId !== 0) return;
      rafId = globalThis.requestAnimationFrame(sync);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelection(null);
      } else {
        scheduleSync();
      }
    };
    const handlePointerUp = () => {
      scheduleSync();
    };
    const handleScroll = () => {
      setSelection((prev) =>
        prev ? inspectContainerTextSelection(rootRef.current) : null,
      );
    };

    document.addEventListener("selectionchange", scheduleSync);
    document.addEventListener("mouseup", handlePointerUp);
    document.addEventListener("keyup", handleKeyDown);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleScroll);

    return () => {
      if (rafId !== 0) globalThis.cancelAnimationFrame(rafId);
      document.removeEventListener("selectionchange", scheduleSync);
      document.removeEventListener("mouseup", handlePointerUp);
      document.removeEventListener("keyup", handleKeyDown);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleScroll);
    };
  }, [enabled, rootRef]);

  return {
    selection,
    dismiss: () => {
      setSelection(null);
      if (typeof window !== "undefined") {
        window.getSelection()?.removeAllRanges();
      }
    },
  };
}

// Positions a fixed floating bar centered above the selection (flipping below if near viewport top).
export function useSelectionBarAnchorPosition(
  barRef: RefObject<HTMLElement | null>,
  anchor: { center: number; top: number; bottom: number } | null,
  gap = 8,
): void {
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el || !anchor) return;
    const position = () => {
      const rect = el.getBoundingClientRect();
      const left = Math.max(
        12,
        Math.min(
          window.innerWidth - rect.width - 12,
          anchor.center - rect.width / 2,
        ),
      );
      const preferAbove = anchor.top - rect.height - gap >= 12;
      const preferredTop = preferAbove
        ? anchor.top - rect.height - gap
        : anchor.bottom + gap;
      const top = Math.max(
        12,
        Math.min(window.innerHeight - rect.height - 12, preferredTop),
      );
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    };
    position();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(position);
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [anchor, barRef, gap]);
}
