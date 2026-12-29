/**
 * Tracks horizontal overflow edges for scrollable tab strips and chip rows so CSS
 * `.pamu-scroll-fade-x` masks appear strictly when hidden content exists on either side.
 */

import { useEffect, useRef, useState } from "react";

const OVERFLOW_THRESHOLD_PX = 2;

// Observes a horizontal scroll container and reports whether content overflows past the left or right edge.
export function useHorizontalScrollFade<
  T extends HTMLElement = HTMLDivElement,
>() {
  const scrollRef = useRef<T | null>(null);
  const [edges, setEdges] = useState({ fadeLeft: false, fadeRight: false });

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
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
    return () => {
      el.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, []);

  return { scrollRef, ...edges };
}
