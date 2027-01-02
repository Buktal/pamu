/**
 * Resolves and applies the active light/dark theme class on documentElement.
 * Keeps system theme synchronized with prefers-color-scheme changes and exposes a reactive hook for components.
 */

import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_UI_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MAX_FONT_FAMILY_CHARS,
  MAX_TERMINAL_FONT_SIZE,
  MAX_UI_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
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

// Clamps an integer UI font size in CSS pixels to the contract range [10, 36].
export function normalizeUiFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_UI_FONT_SIZE;
  return clamp(Math.round(value), MIN_UI_FONT_SIZE, MAX_UI_FONT_SIZE);
}

// Clamps an integer code/diff font size in CSS pixels to the contract range [10, 36].
export function normalizeCodeFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CODE_FONT_SIZE;
  return clamp(Math.round(value), MIN_CODE_FONT_SIZE, MAX_CODE_FONT_SIZE);
}

// Clamps an integer integrated terminal font size in CSS pixels to the contract range [10, 36].
export function normalizeTerminalFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TERMINAL_FONT_SIZE;
  return clamp(
    Math.round(value),
    MIN_TERMINAL_FONT_SIZE,
    MAX_TERMINAL_FONT_SIZE,
  );
}

// Mirrors `core/runtime/src/host_contracts/typography.rs` default stacks and strict font-family allowlist.
export const DEFAULT_UI_FONT_STACK =
  'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji"';

export const DEFAULT_CODE_FONT_STACK =
  '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", monospace';

const ALLOWED_FONT_FAMILY_RE = /^[\p{L}\p{N} \-_.+]+$/u;
const HAS_ALNUM_RE = /[\p{L}\p{N}]/u;
const CSS_GENERIC_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
]);

export type FontFamilyValidationResult =
  | { valid: true; value: string | null }
  | { valid: false; reason: "too_long" | "invalid_chars" };

// Strips at most one matching outer pair of double or single quotes from a font-family segment.
function unquoteFontFamilySegment(segment: string): string {
  if (segment.length >= 2) {
    const first = segment[0];
    const last = segment[segment.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return segment.slice(1, -1).trim();
    }
  }
  return segment;
}

// Normalizes and strictly validates a custom font-family input (mirroring `host_contracts/typography.rs`).
export function normalizeFontFamilyInput(
  raw: string | null | undefined,
): FontFamilyValidationResult {
  if (raw === null || raw === undefined) {
    return { valid: true, value: null };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { valid: true, value: null };
  }
  if ([...trimmed].length > MAX_FONT_FAMILY_CHARS) {
    return { valid: false, reason: "too_long" };
  }
  const segments: string[] = [];
  for (const part of trimmed.split(",")) {
    const family = unquoteFontFamilySegment(part.trim());
    if (
      !family ||
      !ALLOWED_FONT_FAMILY_RE.test(family) ||
      !HAS_ALNUM_RE.test(family)
    ) {
      return { valid: false, reason: "invalid_chars" };
    }
    segments.push(family);
  }
  const normalized = segments.join(", ");
  if ([...normalized].length > MAX_FONT_FAMILY_CHARS) {
    return { valid: false, reason: "too_long" };
  }
  return { valid: true, value: normalized };
}

// Formats a validated custom font family prepended to `defaultStack`, or returns `defaultStack` when unset/invalid.
export function buildCssFontStack(
  customFamily: string | null | undefined,
  defaultStack: string,
): string {
  const result = normalizeFontFamilyInput(customFamily);
  if (!result.valid || result.value === null) {
    return defaultStack;
  }
  const formatted = result.value.split(",").map((part) => {
    const family = part.trim();
    const lower = family.toLowerCase();
    return CSS_GENERIC_FAMILIES.has(lower) ? lower : `"${family}"`;
  });
  return `${formatted.join(", ")}, ${defaultStack}`;
}

/** Event dispatched on `window` whenever integrated terminal font metrics change at runtime. */
export const TERMINAL_TYPOGRAPHY_EVENT = "pamu:terminal-typography-change";

export interface TerminalTypography {
  fontFamily: string;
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

// Applies independent UI, code, and terminal typography CSS custom properties on <html> without modifying root rem geometry.
export function applyTypographyPreferences(params: {
  uiFontSize: number;
  codeFontSize: number;
  terminalFontSize?: number;
  uiFontFamily?: string | null;
  codeFontFamily?: string | null;
  terminalFontFamily?: string | null;
}): void {
  if (typeof document === "undefined") return;
  const uiPx = normalizeUiFontSize(params.uiFontSize);
  const codePx = normalizeCodeFontSize(params.codeFontSize);
  const terminalPx = normalizeTerminalFontSize(
    params.terminalFontSize ?? DEFAULT_TERMINAL_FONT_SIZE,
  );
  const codeLineHeight = codePx + 7;
  const terminalLineHeight = terminalPx + 7;
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty("--ui-font-size", `${uiPx}px`);
  rootStyle.setProperty("--code-font-size", `${codePx}px`);
  rootStyle.setProperty("--code-line-height", `${codeLineHeight}px`);
  rootStyle.setProperty("--terminal-font-size", `${terminalPx}px`);
  rootStyle.setProperty("--terminal-line-height", `${terminalLineHeight}px`);

  const uiFamily = normalizeFontFamilyInput(params.uiFontFamily);
  if (uiFamily.valid && uiFamily.value !== null) {
    rootStyle.setProperty(
      "--ui-font-family",
      buildCssFontStack(uiFamily.value, DEFAULT_UI_FONT_STACK),
    );
  } else {
    rootStyle.removeProperty("--ui-font-family");
  }

  const codeFamily = normalizeFontFamilyInput(params.codeFontFamily);
  if (codeFamily.valid && codeFamily.value !== null) {
    rootStyle.setProperty(
      "--code-font-family",
      buildCssFontStack(codeFamily.value, DEFAULT_CODE_FONT_STACK),
    );
  } else {
    rootStyle.removeProperty("--code-font-family");
  }

  const terminalFamily = normalizeFontFamilyInput(params.terminalFontFamily);
  const resolvedTerminalFontFamily =
    terminalFamily.valid && terminalFamily.value !== null
      ? buildCssFontStack(terminalFamily.value, DEFAULT_CODE_FONT_STACK)
      : DEFAULT_CODE_FONT_STACK;
  if (terminalFamily.valid && terminalFamily.value !== null) {
    rootStyle.setProperty("--terminal-font-family", resolvedTerminalFontFamily);
  } else {
    rootStyle.removeProperty("--terminal-font-family");
  }

  notifyTerminalTypographyListeners({
    fontFamily: resolvedTerminalFontFamily,
    fontSize: terminalPx,
    lineHeight: terminalLineHeight,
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
