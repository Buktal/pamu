/**
 * Verifies App.css declares complete Light and Dark semantic terminal tokens, `readTerminalTheme`
 * maps every xterm.js color slot without raw literals, and `observeTerminalTheme` reacts to `.dark` changes.
 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type CssTokenSource,
  observeTerminalTheme,
  readTerminalTheme,
  readTerminalTypography,
  TERMINAL_THEME_TOKEN_MAP,
} from "@/features/terminal/terminalTheme";

// Extracts `--token: value;` declarations from a named top-level CSS block in App.css.
function parseCssBlockTokens(
  css: string,
  selector: ":root" | ".dark",
): Record<string, string> {
  const escaped = selector.replace(".", "\\.");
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

// Wraps a plain token map in the `CssTokenSource` interface expected by `readTerminalTheme`.
function createTokenSource(tokens: Record<string, string>): CssTokenSource {
  return {
    getPropertyValue(name: string): string {
      return tokens[name] ?? "";
    },
  };
}

describe("terminalTheme semantic token resolution", () => {
  const appCssPath = path.resolve(
    import.meta.dir,
    "..",
    "..",
    "..",
    "ui",
    "App.css",
  );
  const appCss = fs.readFileSync(appCssPath, "utf8");
  const lightTokens = parseCssBlockTokens(appCss, ":root");
  const darkTokens = parseCssBlockTokens(appCss, ".dark");

  test("declares every terminal surface, cursor, selection, and 16 ANSI token in both Light and Dark App.css blocks", () => {
    const requiredTokens = Object.values(TERMINAL_THEME_TOKEN_MAP);
    expect(requiredTokens).toHaveLength(22);

    for (const token of requiredTokens) {
      expect(lightTokens[token]).toBeDefined();
      expect(lightTokens[token]?.length).toBeGreaterThan(0);
      expect(darkTokens[token]).toBeDefined();
      expect(darkTokens[token]?.length).toBeGreaterThan(0);
    }

    // Light and Dark themes must resolve to distinct terminal surfaces and foregrounds.
    const lightTheme = readTerminalTheme(createTokenSource(lightTokens));
    const darkTheme = readTerminalTheme(createTokenSource(darkTokens));

    expect(lightTheme.background).toBe(lightTokens["--terminal-bg"]);
    expect(lightTheme.foreground).toBe(lightTokens["--terminal-fg"]);
    expect(darkTheme.background).toBe(darkTokens["--terminal-bg"]);
    expect(darkTheme.foreground).toBe(darkTokens["--terminal-fg"]);
    expect(lightTheme.background).not.toBe(darkTheme.background);
    expect(lightTheme.foreground).not.toBe(darkTheme.foreground);
    expect(lightTheme.brightWhite).toBe(
      lightTokens["--terminal-ansi-bright-white"],
    );
    expect(darkTheme.brightWhite).toBe(
      darkTokens["--terminal-ansi-bright-white"],
    );

    const searchDecorationTokens = [
      "--terminal-search-match-bg",
      "--terminal-search-match-border",
      "--terminal-search-active-bg",
      "--terminal-search-active-border",
    ] as const;
    for (const token of searchDecorationTokens) {
      expect(lightTokens[token]).toBeDefined();
      expect(lightTokens[token]?.length).toBeGreaterThan(0);
      expect(darkTokens[token]).toBeDefined();
      expect(darkTokens[token]?.length).toBeGreaterThan(0);
    }
  });

  test("resolves independent terminal typography metrics from App.css tokens with safe fallbacks", () => {
    const metrics = readTerminalTypography(createTokenSource(lightTokens));
    expect(metrics.fontSize).toBe(13);
    expect(metrics.lineHeight).toBeCloseTo(20 / 13, 2);
    expect(metrics.fontFamily).toContain("JetBrains Mono Variable");

    const customMetrics = readTerminalTypography(
      createTokenSource({
        "--terminal-font-family":
          '"JetBrainsMono Nerd Font", "JetBrains Mono Variable", monospace',
        "--terminal-font-size": "16px",
        "--terminal-line-height": "23px",
      }),
    );
    expect(customMetrics.fontFamily).toContain("JetBrainsMono Nerd Font");
    expect(customMetrics.fontSize).toBe(16);
    expect(customMetrics.lineHeight).toBeCloseTo(23 / 16, 2);

    const fallback = readTerminalTypography(null);
    expect(fallback.fontSize).toBe(13);
    expect(fallback.fontFamily).toContain("JetBrains Mono Variable");
  });

  test("observes class attribute mutations on documentElement and disconnects cleanly", () => {
    const state: {
      capturedCallback: (() => void) | null;
      disconnected: boolean;
      observedOptions: MutationObserverInit | null;
    } = {
      capturedCallback: null,
      disconnected: false,
      observedOptions: null,
    };

    const originalObserver = globalThis.MutationObserver;
    const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "document",
    );
    class FakeMutationObserver {
      constructor(cb: MutationCallback) {
        state.capturedCallback = () =>
          cb([], this as unknown as MutationObserver);
      }
      observe(_target: Node, options?: MutationObserverInit) {
        state.observedOptions = options ?? null;
      }
      disconnect() {
        state.disconnected = true;
      }
      takeRecords(): MutationRecord[] {
        return [];
      }
    }

    Object.defineProperty(globalThis, "MutationObserver", {
      value: FakeMutationObserver,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: {
        documentElement: { classList: { contains: () => false } },
      },
      configurable: true,
      writable: true,
    });
    try {
      const updates: Array<string | undefined> = [];
      let isDark = false;
      const dispose = observeTerminalTheme(
        (theme) => updates.push(theme.background),
        {
          readTheme: () =>
            readTerminalTheme(
              createTokenSource(isDark ? darkTokens : lightTokens),
            ),
        },
      );

      expect(state.observedOptions).toEqual({
        attributes: true,
        attributeFilter: ["class"],
      });

      isDark = true;
      state.capturedCallback?.();
      isDark = false;
      state.capturedCallback?.();

      expect(updates).toEqual([
        darkTokens["--terminal-bg"],
        lightTokens["--terminal-bg"],
      ]);

      dispose();
      expect(state.disconnected).toBe(true);
    } finally {
      Object.defineProperty(globalThis, "MutationObserver", {
        value: originalObserver,
        configurable: true,
        writable: true,
      });
      if (originalDocumentDescriptor) {
        Object.defineProperty(
          globalThis,
          "document",
          originalDocumentDescriptor,
        );
      } else {
        Reflect.deleteProperty(globalThis, "document");
      }
    }
  });

  test("overrides lazy-loaded xterm.css pure-black viewport and composition-view rules with higher specificity", () => {
    expect(appCss).toMatch(
      /\.pamu-xterm-host\s+\.xterm\s*\{[^}]*background-color:\s*var\(--terminal-bg\);/s,
    );
    expect(appCss).toMatch(
      /\.pamu-xterm-host\s+\.xterm\s+\.xterm-viewport\s*\{[^}]*background-color:\s*var\(--terminal-bg\);/s,
    );
    expect(appCss).toMatch(
      /\.pamu-xterm-host\s+\.xterm\s+\.composition-view\s*\{[^}]*background:\s*var\(--terminal-bg\);[^}]*color:\s*var\(--terminal-fg\);/s,
    );
  });
});
