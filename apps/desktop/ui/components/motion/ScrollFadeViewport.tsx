/**
 * Scrollable vertical viewport that applies 24px top/bottom gradient fade masks
 * strictly on edges with hidden overflow, keeping scroll boundaries crisp.
 */

import { cn } from "cn";
import {
  type HTMLAttributes,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

export interface ScrollFadeViewportProps
  extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  /** Optional external ref merged with the internal scroll-fade observer ref. */
  ref?: Ref<HTMLDivElement>;
  /** Hides native scrollbars and drops reserved gutter while preserving vertical scrolling. */
  hideScrollbar?: boolean;
}

// Wraps a vertically scrollable region with dynamic top/bottom edge fade masks.
export function ScrollFadeViewport({
  ref: externalRef,
  className,
  children,
  hideScrollbar = false,
  onScroll,
  ...props
}: ScrollFadeViewportProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [edges, setEdges] = useState({ top: false, bottom: false });

  const setMergedRef = useCallback(
    (node: HTMLDivElement | null) => {
      viewportRef.current = node;
      if (typeof externalRef === "function") {
        externalRef(node);
      } else if (externalRef) {
        externalRef.current = node;
      }
    },
    [externalRef],
  );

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
      ref={setMergedRef}
      data-fade-top={edges.top ? "true" : "false"}
      data-fade-bottom={edges.bottom ? "true" : "false"}
      onScroll={(event) => {
        syncEdges();
        onScroll?.(event);
      }}
      className={cn(
        "pamu-scroll-fade-y overflow-x-hidden overflow-y-auto overscroll-x-none",
        hideScrollbar ? "pamu-scrollbar-hidden" : "[scrollbar-gutter:stable]",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}
