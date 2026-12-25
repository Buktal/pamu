/**
 * Subscribes to window resize events and collapses shell side panes when the viewport narrows.
 */

import { debounce } from "es-toolkit";
import { useEffect } from "react";
import { useLayoutStore } from "@/state";

// Subscribes to window resizes with a 300ms idle debounce to auto-collapse right side pane then left sidebar.
export function useNarrowViewportAutoCollapse(): void {
  const applyNarrowViewportCollapse = useLayoutStore(
    (state) => state.applyNarrowViewportCollapse,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    applyNarrowViewportCollapse(window.innerWidth);
    const schedule = debounce(() => {
      applyNarrowViewportCollapse(window.innerWidth);
    }, 300);
    window.addEventListener("resize", schedule);
    return () => {
      schedule.cancel();
      window.removeEventListener("resize", schedule);
    };
  }, [applyNarrowViewportCollapse]);
}
