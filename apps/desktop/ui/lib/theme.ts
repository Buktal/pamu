/**
 * Resolves and applies the active light/dark theme class on documentElement.
 * Keeps system theme synchronized with prefers-color-scheme changes and exposes a reactive hook for components.
 */

import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_UI_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MAX_UI_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_UI_FONT_SIZE,
  type ThemePreference,
} from "@pamu/contracts";
import { clamp } from "es-toolkit";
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

// Clamps an integer UI font size in CSS pixels to the contract range [12, 20].
export function normalizeUiFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_UI_FONT_SIZE;
  return clamp(Math.round(value), MIN_UI_FONT_SIZE, MAX_UI_FONT_SIZE);
}

// Clamps an integer code/diff font size in CSS pixels to the contract range [12, 20].
export function normalizeCodeFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CODE_FONT_SIZE;
  return clamp(Math.round(value), MIN_CODE_FONT_SIZE, MAX_CODE_FONT_SIZE);
}

// Applies UI and code typography CSS custom properties on <html> without modifying root rem geometry.
export function applyTypographyPreferences(params: {
  uiFontSize: number;
  codeFontSize: number;
}): void {
  if (typeof document === "undefined") return;
  const uiPx = normalizeUiFontSize(params.uiFontSize);
  const codePx = normalizeCodeFontSize(params.codeFontSize);
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty("--ui-font-size", `${uiPx}px`);
  rootStyle.setProperty("--code-font-size", `${codePx}px`);
  rootStyle.setProperty("--code-line-height", `${codePx + 7}px`);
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
