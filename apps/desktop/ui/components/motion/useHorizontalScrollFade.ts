/**
 * Tracks horizontal overflow edges for scrollable tab strips and chip rows so CSS
 * `.pamu-scroll-fade-x` masks appear strictly when hidden content exists on either side.
 */

import { type DependencyList, useEffect, useRef, useState } from "react";

const OVERFLOW_THRESHOLD_PX = 2;
const EMPTY_DEPS: DependencyList = [];

export interface HorizontalScrollFadeOptions {
  deps?: DependencyList;
  observeChildSelector?: string;
  scrollToEnd?: boolean;
}

// Observes a horizontal scroll container and reports whether content overflows past the left or right edge.
export function useHorizontalScrollFade<T extends HTMLElement = HTMLDivElement>(
  options?: HorizontalScrollFadeOptions,
) {
  const scrollRef = useRef<T | null>(null);
  const [edges, setEdges] = useState({ fadeLeft: false, fadeRight: false });
  const deps = options?.deps ?? EMPTY_DEPS;
  const observeChildSelector = options?.observeChildSelector;
  const scrollToEnd = options?.scrollToEnd ?? false;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (scrollToEnd) {
      el.scrollLeft = el.scrollWidth;
    }
    const update = () => {
      const fadeLeft = el.scrollLeft > OVERFLOW_THRESHOLD_PX;
      const fadeRight =
        el.scrollWidth - el.clientWidth - el.scrollLeft > OVERFLOW_THRESHOLD_PX;
      setEdges((prev) =>
        prev.fadeLeft === fadeLeft && prev.fadeRight === fadeRight
          ? prev
          : { fadeLeft, fadeRight },
      );
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(el);
    if (observer && observeChildSelector) {
      const child =
        el.querySelector(observeChildSelector) ?? el.firstElementChild;
      if (child) observer.observe(child);
    }
    return () => {
      el.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, [observeChildSelector, scrollToEnd, ...deps]);

  return { scrollRef, ...edges };
}
