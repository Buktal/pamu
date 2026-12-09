/**
 * Shared ResizeObserver hook tracking whether a workspace side pane is wide enough
 * for horizontal list+preview splitting instead of vertical stacking.
 */
import { type RefObject, useEffect, useRef, useState } from "react";

export const DEFAULT_WIDE_SPLIT_BREAKPOINT_PX = 560;

// Observes container width and returns a container ref paired with the responsive wide-layout flag.
export function useWideSplitPane(
  breakpointPx: number = DEFAULT_WIDE_SPLIT_BREAKPOINT_PX,
): {
  containerRef: RefObject<HTMLDivElement | null>;
  isWideLayout: boolean;
} {
  const [isWideLayout, setIsWideLayout] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    // Updates the wide-split layout flag whenever the observed container crosses `breakpointPx`.
    const syncWidth = () => {
      setIsWideLayout(element.clientWidth >= breakpointPx);
    };
    syncWidth();
    const observer = new ResizeObserver(syncWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, [breakpointPx]);

  return { containerRef, isWideLayout };
}
