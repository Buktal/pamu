/**
 * Tracks whether the viewport matches the narrow settings icon-rail breakpoint (`< 1024px` / `max-lg`).
 * Defaults to `false` during SSR so server renders match the expanded desktop sidebar.
 */

import { useEffect, useState } from "react";

const COMPACT_SETTINGS_RAIL_QUERY = "(max-width: 1023px)";

// Returns true while the viewport is narrower than `lg` (`1024px`) so compact tooltips and popovers mount only in icon-rail mode.
export function useCompactSettingsRail(): boolean {
  const [isCompact, setIsCompact] = useState<boolean>(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia(COMPACT_SETTINGS_RAIL_QUERY).matches;
  });

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mediaQuery = window.matchMedia(COMPACT_SETTINGS_RAIL_QUERY);
    const syncMatch = () => setIsCompact(mediaQuery.matches);
    syncMatch();
    mediaQuery.addEventListener("change", syncMatch);
    return () => mediaQuery.removeEventListener("change", syncMatch);
  }, []);

  return isCompact;
}
