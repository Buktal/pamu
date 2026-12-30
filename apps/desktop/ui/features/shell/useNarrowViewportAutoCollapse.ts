/**
 * Subscribes to window resize events and collapses shell side panes when the viewport narrows,
 * ignoring hidden, zero-sized, or natively minimized desktop windows.
 */

import { debounce } from "es-toolkit";
import { useEffect } from "react";
import { isDesktopHost, isWindowMinimized } from "@/agent/shell";
import { useLayoutStore } from "@/state";

// Applies narrow-viewport auto-collapse only when the window is visible, non-zero, and not natively minimized.
export async function applyVisibleViewportCollapse(
  applyCollapse: (viewportWidth: number, viewportHeight?: number) => void,
  isActive: () => boolean = () => true,
): Promise<void> {
  if (!isActive() || typeof window === "undefined") return;
  if (typeof document !== "undefined" && document.hidden) return;
  const width = window.innerWidth;
  const height = window.innerHeight;
  if (width <= 0 || height <= 0) return;
  if (isDesktopHost()) {
    try {
      if (await isWindowMinimized()) return;
    } catch {
      return;
    }
    if (!isActive()) return;
    if (typeof document !== "undefined" && document.hidden) return;
    // Skip stale dimensions if another resize arrived while awaiting host minimize state.
    if (window.innerWidth !== width || window.innerHeight !== height) return;
  }
  applyCollapse(width, height);
}

// Subscribes to window resizes with a 300ms idle debounce to auto-collapse right side pane then left sidebar.
export function useNarrowViewportAutoCollapse(): void {
  const applyNarrowViewportCollapse = useLayoutStore(
    (state) => state.applyNarrowViewportCollapse,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    let disposed = false;
    const isActive = () => !disposed;
    const evaluate = () => {
      void applyVisibleViewportCollapse(applyNarrowViewportCollapse, isActive);
    };
    evaluate();
    const schedule = debounce(evaluate, 300);
    window.addEventListener("resize", schedule);
    return () => {
      disposed = true;
      schedule.cancel();
      window.removeEventListener("resize", schedule);
    };
  }, [applyNarrowViewportCollapse]);
}
