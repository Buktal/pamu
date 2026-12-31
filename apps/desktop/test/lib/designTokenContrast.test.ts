/**
 * Static WCAG 2.2 Level AA contrast regression tests for Light (`:root`) and Dark (`.dark`)
 * semantic color tokens declared in `apps/desktop/ui/App.css`.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

const MIN_NON_TEXT_CONTRAST = 3.0;
const MIN_TEXT_CONTRAST = 4.5;

const SURFACES = ["--background", "--card", "--input", "--sidebar"] as const;
const INTERACTIVE_BORDERS = ["--control-border"] as const;

// Extracts `--token: value;` declarations from a top-level CSS rule block in App.css.
function parseCssBlockTokens(
  css: string,
  selector: ":root" | ".dark" | "@theme inline",
): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blockMatch = css.match(
    new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`),
  );
  if (!blockMatch?.[1]) {
    throw new Error(`Could not locate ${selector} block in App.css`);
  }
  const tokens: Record<string, string> = {};
  for (const match of blockMatch[1].matchAll(
    /^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/gm,
  )) {
    if (match[1] && match[2]) {
      tokens[match[1]] = match[2].trim();
    }
  }
  return tokens;
}

// Parses a hex (`#rgb` / `#rrggbb`) or CSS Color 4 `rgb(r g b [/ alpha])` color literal.
function parseColor(raw: string): RgbaColor {
  const value = raw.trim().toLowerCase();
  const hex6 = value.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/);
  if (hex6?.[1] && hex6[2] && hex6[3]) {
    return {
      r: Number.parseInt(hex6[1], 16),
      g: Number.parseInt(hex6[2], 16),
      b: Number.parseInt(hex6[3], 16),
      a: 1,
    };
  }
  const hex3 = value.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/);
  if (hex3?.[1] && hex3[2] && hex3[3]) {
    return {
      r: Number.parseInt(hex3[1] + hex3[1], 16),
      g: Number.parseInt(hex3[2] + hex3[2], 16),
      b: Number.parseInt(hex3[3] + hex3[3], 16),
      a: 1,
    };
  }
  const rgbMatch = value.match(
    /^rgb\(\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)(?:\s*\/\s*(\d+(?:\.\d+)?)(%?))?\s*\)$/,
  );
  if (rgbMatch?.[1] && rgbMatch[2] && rgbMatch[3]) {
    const alphaRaw = rgbMatch[4] ? Number.parseFloat(rgbMatch[4]) : 1;
    const alpha = rgbMatch[5] === "%" ? alphaRaw / 100 : alphaRaw;
    return {
      r: Number.parseFloat(rgbMatch[1]),
      g: Number.parseFloat(rgbMatch[2]),
      b: Number.parseFloat(rgbMatch[3]),
      a: alpha,
    };
  }
  throw new Error(`Unsupported color token format: ${raw}`);
}

// Alpha-composites a foreground RGBA color over an opaque background color in sRGB space.
function compositeOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  if (bg.a !== 1) {
    throw new Error("Background surface color must be opaque");
  }
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

// Converts an 8-bit sRGB channel value to linearized WCAG 2.2 luminance space.
function linearizeChannel(channel: number): number {
  const srgb = channel / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

// Computes WCAG 2.2 relative luminance for an opaque sRGB color.
function relativeLuminance(color: RgbaColor): number {
  return (
    0.2126 * linearizeChannel(color.r) +
    0.7152 * linearizeChannel(color.g) +
    0.0722 * linearizeChannel(color.b)
  );
}

// Computes the WCAG 2.2 contrast ratio of `fg` rendered over opaque `bg`.
function contrastRatio(fgRaw: string, bgRaw: string): number {
  const bg = parseColor(bgRaw);
  const fg = compositeOver(parseColor(fgRaw), bg);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

// Reads a required token from a parsed CSS token map.
function requireToken(tokens: Record<string, string>, name: string): string {
  const value = tokens[name];
  if (!value) {
    throw new Error(`Missing required CSS token ${name}`);
  }
  return value;
}

describe("design token WCAG 2.2 Level AA contrast", () => {
  const appCssPath = resolve(import.meta.dir, "../../ui/App.css");
  const appCss = readFileSync(appCssPath, "utf8");
  const lightTokens = parseCssBlockTokens(appCss, ":root");
  const darkTokens = parseCssBlockTokens(appCss, ".dark");
  const themeTokens = parseCssBlockTokens(appCss, "@theme inline");

  test("Light theme interactive borders meet WCAG 2.2 SC 1.4.11 (>= 3.0:1)", () => {
    for (const borderToken of INTERACTIVE_BORDERS) {
      const fg = requireToken(lightTokens, borderToken);
      for (const surfaceToken of SURFACES) {
        const bg = requireToken(lightTokens, surfaceToken);
        const ratio = contrastRatio(fg, bg);
        expect(
          ratio,
          `Light ${borderToken} (${fg}) on ${surfaceToken} (${bg}) = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(MIN_NON_TEXT_CONTRAST);
      }
    }
  });

  test("Light theme placeholder and readable status text tokens meet WCAG 2.2 SC 1.4.3 (>= 4.5:1)", () => {
    for (const textToken of [
      "--muted-foreground",
      "--subtle-foreground",
      "--placeholder-foreground",
      "--info",
      "--success",
      "--primary-surface-foreground",
      "--info-surface-foreground",
      "--success-surface-foreground",
      "--warning-surface-foreground",
      "--destructive-surface-foreground",
    ] as const) {
      const fg = requireToken(lightTokens, textToken);
      for (const surfaceToken of SURFACES) {
        const bg = requireToken(lightTokens, surfaceToken);
        const ratio = contrastRatio(fg, bg);
        expect(
          ratio,
          `Light ${textToken} (${fg}) on ${surfaceToken} (${bg}) = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
      }
    }

    const destructiveFgRatio = contrastRatio(
      requireToken(lightTokens, "--destructive-foreground"),
      requireToken(lightTokens, "--destructive"),
    );
    expect(destructiveFgRatio).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);

    const destructiveSolidFgRatio = contrastRatio(
      requireToken(lightTokens, "--destructive-solid-foreground"),
      requireToken(lightTokens, "--destructive-solid"),
    );
    expect(destructiveSolidFgRatio).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
  });

  test("Dark theme interactive borders meet WCAG 2.2 SC 1.4.11 (>= 3.0:1)", () => {
    for (const borderToken of INTERACTIVE_BORDERS) {
      const fg = requireToken(darkTokens, borderToken);
      for (const surfaceToken of SURFACES) {
        const bg = requireToken(darkTokens, surfaceToken);
        const ratio = contrastRatio(fg, bg);
        expect(
          ratio,
          `Dark ${borderToken} (${fg}) on ${surfaceToken} (${bg}) = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(MIN_NON_TEXT_CONTRAST);
      }
    }
  });

  test("Dark theme placeholder, semantic status, and destructive text tokens meet WCAG 2.2 SC 1.4.3 (>= 4.5:1)", () => {
    for (const textToken of [
      "--muted-foreground",
      "--subtle-foreground",
      "--placeholder-foreground",
      "--info",
      "--success",
      "--warning",
      "--destructive",
      "--primary-surface-foreground",
      "--info-surface-foreground",
      "--success-surface-foreground",
      "--warning-surface-foreground",
      "--destructive-surface-foreground",
    ] as const) {
      const fg = requireToken(darkTokens, textToken);
      for (const surfaceToken of SURFACES) {
        const bg = requireToken(darkTokens, surfaceToken);
        const ratio = contrastRatio(fg, bg);
        expect(
          ratio,
          `Dark ${textToken} (${fg}) on ${surfaceToken} (${bg}) = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
      }
    }

    const destructiveFgRatio = contrastRatio(
      requireToken(darkTokens, "--destructive-foreground"),
      requireToken(darkTokens, "--destructive"),
    );
    expect(destructiveFgRatio).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);

    const destructiveSolidFgRatio = contrastRatio(
      requireToken(darkTokens, "--destructive-solid-foreground"),
      requireToken(darkTokens, "--destructive-solid"),
    );
    expect(destructiveSolidFgRatio).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
  });

  test("preserves translucent hairline borders, focus ring, and Tailwind @theme inline mappings", () => {
    // Structural dividers and input/outline borders remain calm translucent hairlines.
    expect(lightTokens["--border"]).toBe("rgb(13 13 13 / 10%)");
    expect(lightTokens["--border-subtle"]).toBe("rgb(13 13 13 / 6%)");
    expect(lightTokens["--input-border"]).toBe("rgb(13 13 13 / 12%)");
    expect(lightTokens["--input-border-hover"]).toBe("rgb(13 13 13 / 18%)");
    expect(lightTokens["--input-border-focused"]).toBe("rgb(13 13 13 / 24%)");
    expect(lightTokens["--warning"]).toBe("#b86000");
    expect(darkTokens["--border"]).toBe("rgb(255 255 255 / 10%)");
    expect(darkTokens["--border-subtle"]).toBe("rgb(255 255 255 / 6%)");
    expect(darkTokens["--input-border"]).toBe("rgb(255 255 255 / 10%)");
    expect(darkTokens["--input-border-hover"]).toBe("rgb(255 255 255 / 16%)");
    expect(darkTokens["--input-border-focused"]).toBe("rgb(255 255 255 / 22%)");

    // Focus ring tokens remain explicitly defined in both themes.
    expect(lightTokens["--ring"]).toBe("#2f6bc8");
    expect(darkTokens["--ring"]).toBe("#6a9be8");

    // Tailwind @theme inline exposes all retuned and added semantic tokens.
    expect(themeTokens["--color-placeholder-foreground"]).toBe(
      "var(--placeholder-foreground)",
    );
    expect(themeTokens["--color-input-border"]).toBe("var(--input-border)");
    expect(themeTokens["--color-input-border-hover"]).toBe(
      "var(--input-border-hover)",
    );
    expect(themeTokens["--color-input-border-focused"]).toBe(
      "var(--input-border-focused)",
    );
    expect(themeTokens["--color-control-border"]).toBe("var(--control-border)");
    expect(themeTokens["--color-destructive-solid-foreground"]).toBe(
      "var(--destructive-solid-foreground)",
    );
  });

  test("Status indicator and switch-track tokens meet WCAG 2.2 SC 1.4.11 (>= 3.0:1) across key surfaces", () => {
    const indicatorSurfaces = ["--sidebar", "--background", "--card"] as const;
    const indicatorTokens = [
      "--info",
      "--success",
      "--warning",
      "--destructive",
      "--switch-track-off",
    ] as const;

    for (const theme of [
      { name: "Light", tokens: lightTokens },
      { name: "Dark", tokens: darkTokens },
    ]) {
      for (const token of indicatorTokens) {
        const fg = requireToken(theme.tokens, token);
        for (const surface of indicatorSurfaces) {
          const bg = requireToken(theme.tokens, surface);
          const ratio = contrastRatio(fg, bg);
          expect(
            ratio,
            `${theme.name} ${token} (${fg}) on ${surface} (${bg}) = ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(MIN_NON_TEXT_CONTRAST);
        }
      }
    }
  });

  test("Destructive menu item hover text meets WCAG 2.2 SC 1.4.3 (>= 4.5:1) in Light and Dark themes", () => {
    for (const theme of [
      { name: "Light", tokens: lightTokens },
      { name: "Dark", tokens: darkTokens },
    ]) {
      const menuBg = parseColor(requireToken(theme.tokens, "--menu"));
      const hoverFill = compositeOver(
        parseColor(requireToken(theme.tokens, "--destructive-surface")),
        menuBg,
      );
      const fg = parseColor(
        requireToken(theme.tokens, "--destructive-surface-foreground"),
      );
      const l1 = relativeLuminance(compositeOver(fg, hoverFill));
      const l2 = relativeLuminance(hoverFill);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      expect(
        ratio,
        `${theme.name} destructive menu hover = ${ratio.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
    }
  });
});
