/**
 * Resolves live xterm.js color themes and typography strictly from App.css semantic CSS custom properties.
 * Contains zero raw color literals and synchronizes live theme updates via MutationObserver on root `.dark`.
 */
import type { ISearchOptions } from "@xterm/addon-search";
import type { ITheme } from "@xterm/xterm";

export interface CssTokenSource {
  getPropertyValue(name: string): string;
}

export interface TerminalTypographyMetrics {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
}

const DEFAULT_TERMINAL_FONT_SIZE = 13;
const DEFAULT_TERMINAL_LINE_HEIGHT_PX = 20;
const DEFAULT_TERMINAL_FONT_FAMILY =
  '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

/** Complete mapping from xterm.js `ITheme` keys to App.css semantic terminal custom properties. */
export const TERMINAL_THEME_TOKEN_MAP: Readonly<
  Record<
    | "background"
    | "foreground"
    | "cursor"
    | "cursorAccent"
    | "selectionBackground"
    | "selectionForeground"
    | "black"
    | "red"
    | "green"
    | "yellow"
    | "blue"
    | "magenta"
    | "cyan"
    | "white"
    | "brightBlack"
    | "brightRed"
    | "brightGreen"
    | "brightYellow"
    | "brightBlue"
    | "brightMagenta"
    | "brightCyan"
    | "brightWhite",
    string
  >
> = {
  background: "--terminal-bg",
  foreground: "--terminal-fg",
  cursor: "--terminal-cursor",
  cursorAccent: "--terminal-cursor-accent",
  selectionBackground: "--terminal-selection-bg",
  selectionForeground: "--terminal-selection-fg",
  black: "--terminal-ansi-black",
  red: "--terminal-ansi-red",
  green: "--terminal-ansi-green",
  yellow: "--terminal-ansi-yellow",
  blue: "--terminal-ansi-blue",
  magenta: "--terminal-ansi-magenta",
  cyan: "--terminal-ansi-cyan",
  white: "--terminal-ansi-white",
  brightBlack: "--terminal-ansi-bright-black",
  brightRed: "--terminal-ansi-bright-red",
  brightGreen: "--terminal-ansi-bright-green",
  brightYellow: "--terminal-ansi-bright-yellow",
  brightBlue: "--terminal-ansi-bright-blue",
  brightMagenta: "--terminal-ansi-bright-magenta",
  brightCyan: "--terminal-ansi-bright-cyan",
  brightWhite: "--terminal-ansi-bright-white",
};

// Resolves the active computed CSSStyleDeclaration for documentElement when running in a browser WebView.
function getDefaultStyleSource(): CssTokenSource | null {
  if (
    typeof document === "undefined" ||
    typeof getComputedStyle !== "function"
  ) {
    return null;
  }
  return getComputedStyle(document.documentElement);
}

// Reads a trimmed CSS custom property value from the provided style source.
function readCssToken(
  source: CssTokenSource | null,
  tokenName: string,
): string | undefined {
  if (!source) return undefined;
  const value = source.getPropertyValue(tokenName).trim();
  return value.length > 0 ? value : undefined;
}

// Builds an xterm.js `ITheme` dynamically from App.css `--terminal-*` semantic CSS variables.
export function readTerminalTheme(
  styleSource: CssTokenSource | null = getDefaultStyleSource(),
): ITheme {
  const theme: ITheme = {};
  for (const [themeKey, tokenName] of Object.entries(
    TERMINAL_THEME_TOKEN_MAP,
  ) as Array<[keyof typeof TERMINAL_THEME_TOKEN_MAP, string]>) {
    const resolved = readCssToken(styleSource, tokenName);
    if (resolved !== undefined) {
      theme[themeKey] = resolved;
    }
  }
  return theme;
}

// Parses a positive numeric pixel token from App.css, falling back safely when unavailable.
function parsePxToken(
  source: CssTokenSource | null,
  tokenName: string,
  fallback: number,
): number {
  const raw = readCssToken(source, tokenName);
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Reads monospace font family, size, and relative line height ratio from App.css tokens.
export function readTerminalTypography(
  styleSource: CssTokenSource | null = getDefaultStyleSource(),
): TerminalTypographyMetrics {
  const fontFamily =
    readCssToken(styleSource, "--font-mono") ?? DEFAULT_TERMINAL_FONT_FAMILY;
  const fontSize = parsePxToken(
    styleSource,
    "--terminal-font-size",
    DEFAULT_TERMINAL_FONT_SIZE,
  );
  const lineHeightPx = parsePxToken(
    styleSource,
    "--terminal-line-height",
    DEFAULT_TERMINAL_LINE_HEIGHT_PX,
  );
  return {
    fontFamily,
    fontSize,
    lineHeight: Number((lineHeightPx / fontSize).toFixed(3)),
  };
}

/** Semantic App.css custom properties feeding `@xterm/addon-search` match decorations. */
export const TERMINAL_SEARCH_DECORATION_TOKENS = {
  matchBackground: "--terminal-search-match-bg",
  matchBorder: "--terminal-search-match-border",
  activeMatchBackground: "--terminal-search-active-bg",
  activeMatchBorder: "--terminal-search-active-border",
} as const;

// Builds `@xterm/addon-search` decoration colors strictly from App.css `#RRGGBB` semantic tokens.
export function readTerminalSearchDecorations(
  styleSource: CssTokenSource | null = getDefaultStyleSource(),
): ISearchOptions["decorations"] | undefined {
  const matchBackground = readCssToken(
    styleSource,
    TERMINAL_SEARCH_DECORATION_TOKENS.matchBackground,
  );
  const matchBorder = readCssToken(
    styleSource,
    TERMINAL_SEARCH_DECORATION_TOKENS.matchBorder,
  );
  const activeMatchBackground = readCssToken(
    styleSource,
    TERMINAL_SEARCH_DECORATION_TOKENS.activeMatchBackground,
  );
  const activeMatchBorder = readCssToken(
    styleSource,
    TERMINAL_SEARCH_DECORATION_TOKENS.activeMatchBorder,
  );
  if (!matchBackground || !activeMatchBackground) {
    return undefined;
  }
  return {
    matchBackground,
    matchBorder,
    matchOverviewRuler: matchBorder ?? matchBackground,
    activeMatchBackground,
    activeMatchBorder,
    activeMatchColorOverviewRuler: activeMatchBorder ?? activeMatchBackground,
  };
}

// Watches documentElement `.dark` class mutations and pushes refreshed semantic xterm themes live.
export function observeTerminalTheme(
  onThemeChange: (theme: ITheme) => void,
  options?: {
    target?: Element | null;
    readTheme?: () => ITheme;
  },
): () => void {
  const target =
    options?.target ??
    (typeof document !== "undefined" ? document.documentElement : null);
  if (!target || typeof MutationObserver === "undefined") {
    return () => {};
  }
  const readTheme = options?.readTheme ?? (() => readTerminalTheme());
  const observer = new MutationObserver(() => {
    onThemeChange(readTheme());
  });
  observer.observe(target, {
    attributes: true,
    attributeFilter: ["class"],
  });
  return () => observer.disconnect();
}
