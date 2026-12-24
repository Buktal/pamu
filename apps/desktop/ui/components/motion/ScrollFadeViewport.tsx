/**
 * Scrollable vertical viewport that applies 24px top/bottom gradient fade masks
 * strictly on edges with hidden overflow, keeping scroll boundaries crisp.
 */

import { cn } from "cn";
import {
  type HTMLAttributes,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

export interface ScrollFadeViewportProps
  extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

// Wraps a vertically scrollable region with dynamic top/bottom edge fade masks.
export function ScrollFadeViewport({
  className,
  children,
  onScroll,
  ...props
}: ScrollFadeViewportProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [edges, setEdges] = useState({ top: false, bottom: false });

  const syncEdges = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const top = el.scrollTop > 1;
    const bottom = el.scrollTop < el.scrollHeight - el.clientHeight - 1;
    setEdges((prev) =>
      prev.top === top && prev.bottom === bottom ? prev : { top, bottom },
    );
  }, []);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    syncEdges();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncEdges);
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncEdges]);

  return (
    <div
      ref={viewportRef}
      data-fade-top={edges.top ? "true" : "false"}
      data-fade-bottom={edges.bottom ? "true" : "false"}
      onScroll={(event) => {
        syncEdges();
        onScroll?.(event);
      }}
      className={cn(
        "pamu-scroll-fade-y overflow-y-auto [scrollbar-gutter:stable]",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}
