/**
 * Tracks whether the Settings sidebar should render as a compact 68px icon rail, combining the
 * `< 1120px` auto-collapse breakpoint with an ephemeral manual toggle override that resets whenever
 * the viewport crosses the breakpoint.
 */

import { useEffect, useState } from "react";
import {
  isSettingsViewportCompact,
  resolveSettingsSidebarCompact,
  SETTINGS_COMPACT_RAIL_QUERY,
  useLayoutStore,
} from "@/state";

// Returns effective Settings icon-rail state driven by `< 1120px` auto-collapse and manual override.
export function useCompactSettingsRail(): boolean {
  const [viewportCompact, setViewportCompact] = useState<boolean>(
    isSettingsViewportCompact,
  );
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
    const mediaQuery = window.matchMedia(SETTINGS_COMPACT_RAIL_QUERY);
    setViewportCompact(mediaQuery.matches);
    const handleChange = () => {
      setViewportCompact(mediaQuery.matches);
      useLayoutStore.getState().setSettingsSidebarCompactOverride(null);
    };
    mediaQuery.addEventListener("change", handleChange);
    return () => mediaQuery.removeEventListener("change", handleChange);
  }, []);

  return resolveSettingsSidebarCompact(override, viewportCompact);
}
