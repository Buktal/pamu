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
import { useSyncExternalStore } from "react";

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

/** Event dispatched on `window` whenever code/terminal font metrics change at runtime. */
export const TERMINAL_TYPOGRAPHY_EVENT = "pamu:terminal-typography-change";

export interface TerminalTypography {
  fontSize: number;
  lineHeight: number;
}

const terminalTypographyListeners = new Set<
  (typography: TerminalTypography) => void
>();

// Notifies registered listeners and dispatches the window event after updating terminal font CSS variables.
function notifyTerminalTypographyListeners(
  typography: TerminalTypography,
): void {
  for (const listener of terminalTypographyListeners) {
    listener(typography);
  }
  if (
    typeof window !== "undefined" &&
    typeof window.dispatchEvent === "function" &&
    typeof CustomEvent === "function"
  ) {
    window.dispatchEvent(
      new CustomEvent<TerminalTypography>(TERMINAL_TYPOGRAPHY_EVENT, {
        detail: typography,
      }),
    );
  }
}

// Subscribes to live code-to-terminal typography updates triggered by `applyTypographyPreferences`.
export function subscribeTerminalTypography(
  listener: (typography: TerminalTypography) => void,
): () => void {
  terminalTypographyListeners.add(listener);
  return () => {
    terminalTypographyListeners.delete(listener);
  };
}

// Applies UI, code, and synchronized terminal typography CSS custom properties on <html> without modifying root rem geometry.
export function applyTypographyPreferences(params: {
  uiFontSize: number;
  codeFontSize: number;
}): void {
  if (typeof document === "undefined") return;
  const uiPx = normalizeUiFontSize(params.uiFontSize);
  const codePx = normalizeCodeFontSize(params.codeFontSize);
  const codeLineHeight = codePx + 7;
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty("--ui-font-size", `${uiPx}px`);
  rootStyle.setProperty("--code-font-size", `${codePx}px`);
  rootStyle.setProperty("--code-line-height", `${codeLineHeight}px`);
  rootStyle.setProperty("--terminal-font-size", `${codePx}px`);
  rootStyle.setProperty("--terminal-line-height", `${codeLineHeight}px`);
  notifyTerminalTypographyListeners({
    fontSize: codePx,
    lineHeight: codeLineHeight,
  });
}

// Subscribes to OS color-scheme changes while the user has "system" selected.
export function watchSystemTheme(preference: ThemePreference): () => void {
  if (preference !== "system") return () => {};
  const media = window.matchMedia(DARK_MEDIA_QUERY);
  const handleChange = () => applyThemePreference("system");
  media.addEventListener("change", handleChange);
  return () => media.removeEventListener("change", handleChange);
}

const themeModeListeners = new Set<() => void>();
let sharedThemeObserver: MutationObserver | null = null;

// Notifies all active root-theme listeners after a `documentElement` class mutation.
function notifyThemeModeListeners(): void {
  for (const listener of themeModeListeners) {
    listener();
  }
}

// Attaches the single shared `MutationObserver` to `documentElement` when the first subscriber registers.
function ensureThemeObserver(): void {
  if (
    sharedThemeObserver !== null ||
    typeof document === "undefined" ||
    typeof MutationObserver === "undefined"
  ) {
    return;
  }
  const observer = new MutationObserver(notifyThemeModeListeners);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class"],
  });
  sharedThemeObserver = observer;
}

// Disconnects the shared `MutationObserver` once the final subscriber unsubscribes.
function releaseThemeObserverIfUnused(): void {
  if (themeModeListeners.size > 0 || sharedThemeObserver === null) return;
  sharedThemeObserver.disconnect();
  sharedThemeObserver = null;
}

// Subscribes to `documentElement` class mutations through one ref-counted shared `MutationObserver`.
export function subscribeResolvedThemeMode(listener: () => void): () => void {
  themeModeListeners.add(listener);
  ensureThemeObserver();
  return () => {
    themeModeListeners.delete(listener);
    releaseThemeObserverIfUnused();
  };
}

// Reactively tracks the active light/dark mode applied to documentElement via the shared theme observer.
export function useResolvedThemeMode(): ResolvedThemeMode {
  return useSyncExternalStore(
    subscribeResolvedThemeMode,
    readDocumentThemeMode,
    readDocumentThemeMode,
  );
}
