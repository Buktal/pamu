/**
 * Resolves and applies the active light/dark theme class on documentElement.
 * Keeps system theme synchronized with prefers-color-scheme changes and exposes a reactive hook for components.
 */

import type { ThemePreference } from "@pamu/contracts";
import { useEffect, useState } from "react";

export type ResolvedThemeMode = "light" | "dark";

const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

// Evaluates whether dark mode should be active for the given theme preference.
export function resolveIsDark(preference: ThemePreference): boolean {
  if (preference === "dark") return true;
  if (preference === "light") return false;
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia(DARK_MEDIA_QUERY).matches;
}

// Reads the currently applied light/dark mode from the document root class or OS media query.
export function readDocumentThemeMode(): ResolvedThemeMode {
  if (typeof document !== "undefined") {
    return document.documentElement.classList.contains("dark")
      ? "dark"
      : "light";
  }
  return "dark";
}

// Toggles the .dark class on <html> so semantic CSS variables and Tailwind dark: utilities align.
export function applyThemePreference(preference: ThemePreference): void {
  if (typeof document === "undefined") return;
  const isDark = resolveIsDark(preference);
  document.documentElement.classList.toggle("dark", isDark);
  document.documentElement.style.colorScheme = isDark ? "dark" : "light";
}

// Subscribes to OS color-scheme changes while the user has "system" selected.
export function watchSystemTheme(preference: ThemePreference): () => void {
  if (preference !== "system") return () => {};
  const media = window.matchMedia(DARK_MEDIA_QUERY);
  const handleChange = () => applyThemePreference("system");
  media.addEventListener("change", handleChange);
  return () => media.removeEventListener("change", handleChange);
}

// Reactively tracks the active light/dark mode applied to documentElement without coupling to feature stores.
export function useResolvedThemeMode(): ResolvedThemeMode {
  const [mode, setMode] = useState<ResolvedThemeMode>(readDocumentThemeMode);

  useEffect(() => {
    if (
      typeof document === "undefined" ||
      typeof MutationObserver === "undefined"
    ) {
      return;
    }
    const sync = () => setMode(readDocumentThemeMode());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => observer.disconnect();
  }, []);

  return mode;
}
