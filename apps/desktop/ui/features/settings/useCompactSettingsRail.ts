/**
 * Tracks whether the Settings sidebar should render as a compact 68px icon rail, combining the
 * `< 1120px` auto-collapse breakpoint with an ephemeral manual toggle override that resets whenever
 * the viewport crosses the breakpoint.
 */

import { useEffect, useRef, useState } from "react";
import { isDesktopHost, isWindowMinimized } from "@/agent/shell";
import {
  isSettingsViewportCompact,
  resolveSettingsSidebarCompact,
  SETTINGS_COMPACT_RAIL_QUERY,
  useLayoutStore,
} from "@/state";

// Returns whether the viewport is currently hidden or collapsed to zero dimensions.
function isViewportHiddenOrZero(): boolean {
  if (typeof document !== "undefined" && document.hidden) return true;
  return (
    typeof window !== "undefined" &&
    (window.innerWidth <= 0 || window.innerHeight <= 0)
  );
}

// Returns effective Settings icon-rail state driven by `< 1120px` auto-collapse and manual override.
export function useCompactSettingsRail(): boolean {
  const [viewportCompact, setViewportCompact] = useState<boolean>(
    isSettingsViewportCompact,
  );
  const lastViewportCompactRef = useRef<boolean>(viewportCompact);
  const override = useLayoutStore(
    (state) => state.settingsSidebarCompactOverride,
  );

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    let disposed = false;
    const mediaQuery = window.matchMedia(SETTINGS_COMPACT_RAIL_QUERY);
    if (!isViewportHiddenOrZero()) {
      lastViewportCompactRef.current = mediaQuery.matches;
      setViewportCompact(mediaQuery.matches);
    }
    const handleChange = async () => {
      if (disposed || isViewportHiddenOrZero()) return;
      const nextMatches = mediaQuery.matches;
      if (isDesktopHost()) {
        try {
          if (await isWindowMinimized()) return;
        } catch {
          return;
        }
        if (disposed || isViewportHiddenOrZero()) return;
        if (mediaQuery.matches !== nextMatches) return;
      }
      if (nextMatches === lastViewportCompactRef.current) return;
      lastViewportCompactRef.current = nextMatches;
      setViewportCompact(nextMatches);
      useLayoutStore.getState().setSettingsSidebarCompactOverride(null);
    };
    const onChange = () => {
      void handleChange();
    };
    mediaQuery.addEventListener("change", onChange);
    return () => {
      disposed = true;
      mediaQuery.removeEventListener("change", onChange);
    };
  }, []);

  return resolveSettingsSidebarCompact(override, viewportCompact);
}
