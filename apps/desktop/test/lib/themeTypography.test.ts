/**
 * Unit tests for independent UI, code, and terminal typography preferences
 * (`uiFontSize`/`uiFontFamily`, `codeFontSize`/`codeFontFamily`/`codeWordWrap`,
 * `terminalFontSize`/`terminalFontFamily`).
 * Verifies clamping, strict font-family allowlist validation, CSS stack formatting,
 * root CSS variable updates without mutating root `rem` geometry or WebView zoom,
 * and `useSettingsStore` optimistic patching + failure rollback.
 */

import { afterEach, describe, expect, test } from "bun:test";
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
} from "@pamu/contracts";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  applyTypographyPreferences,
  buildCssFontStack,
  DEFAULT_CODE_FONT_STACK,
  DEFAULT_UI_FONT_STACK,
  normalizeCodeFontSize,
  normalizeFontFamilyInput,
  normalizeTerminalFontSize,
  normalizeUiFontSize,
  subscribeTerminalTypography,
  type TerminalTypography,
} from "@/lib/theme";
import { appToast, useSettingsStore } from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

afterEach(() => {
  resetTestTransports();
  appToast.dismissAll();
  useSettingsStore.setState({ settings: DEFAULT_DESKTOP_SETTINGS });
  if (typeof document !== "undefined") {
    for (const token of [
      "--ui-font-size",
      "--ui-font-family",
      "--code-font-size",
      "--code-line-height",
      "--code-font-family",
      "--terminal-font-size",
      "--terminal-line-height",
      "--terminal-font-family",
      "font-size",
    ]) {
      document.documentElement.style.removeProperty(token);
    }
  }
});

describe("independent UI, code, and terminal typography helpers", () => {
  test("clamps UI, code, and terminal font sizes to [10, 36] and falls back on non-finite values", () => {
    expect(normalizeUiFontSize(9)).toBe(MIN_UI_FONT_SIZE);
    expect(normalizeUiFontSize(10)).toBe(10);
    expect(normalizeUiFontSize(36)).toBe(36);
    expect(normalizeUiFontSize(37)).toBe(MAX_UI_FONT_SIZE);
    expect(normalizeUiFontSize(Number.NaN)).toBe(DEFAULT_UI_FONT_SIZE);

    expect(normalizeCodeFontSize(9)).toBe(MIN_CODE_FONT_SIZE);
    expect(normalizeCodeFontSize(10)).toBe(10);
    expect(normalizeCodeFontSize(36)).toBe(36);
    expect(normalizeCodeFontSize(37)).toBe(MAX_CODE_FONT_SIZE);
    expect(normalizeCodeFontSize(Number.POSITIVE_INFINITY)).toBe(
      DEFAULT_CODE_FONT_SIZE,
    );

    expect(normalizeTerminalFontSize(8)).toBe(MIN_TERMINAL_FONT_SIZE);
    expect(normalizeTerminalFontSize(10)).toBe(10);
    expect(normalizeTerminalFontSize(36)).toBe(36);
    expect(normalizeTerminalFontSize(40)).toBe(MAX_TERMINAL_FONT_SIZE);
    expect(normalizeTerminalFontSize(Number.NaN)).toBe(
      DEFAULT_TERMINAL_FONT_SIZE,
    );
  });

  test("strictly validates font-family allowlists, enforces 128-char cap, and formats safe CSS stacks", () => {
    expect(normalizeFontFamilyInput(null)).toEqual({
      valid: true,
      value: null,
    });
    expect(normalizeFontFamilyInput("   ")).toEqual({
      valid: true,
      value: null,
    });
    expect(normalizeFontFamilyInput("  JetBrainsMono Nerd Font  ")).toEqual({
      valid: true,
      value: "JetBrainsMono Nerd Font",
    });
    expect(normalizeFontFamilyInput("Inter ,  微软雅黑 , M+ 1m")).toEqual({
      valid: true,
      value: "Inter, 微软雅黑, M+ 1m",
    });
    expect(
      normalizeFontFamilyInput("'JetBrains Mono', 'PingFang SC', monospace"),
    ).toEqual({
      valid: true,
      value: "JetBrains Mono, PingFang SC, monospace",
    });
    expect(normalizeFontFamilyInput('"霞鹜文楷", sans-serif')).toEqual({
      valid: true,
      value: "霞鹜文楷, sans-serif",
    });
    expect(
      buildCssFontStack(
        "'JetBrains Mono', 'PingFang SC', monospace",
        DEFAULT_CODE_FONT_STACK,
      ),
    ).toBe(
      `"JetBrains Mono", "PingFang SC", monospace, ${DEFAULT_CODE_FONT_STACK}`,
    );
    expect(
      buildCssFontStack('"霞鹜文楷", sans-serif', DEFAULT_UI_FONT_STACK),
    ).toBe(`"霞鹜文楷", sans-serif, ${DEFAULT_UI_FONT_STACK}`);
    expect(normalizeFontFamilyInput("A".repeat(MAX_FONT_FAMILY_CHARS))).toEqual(
      {
        valid: true,
        value: "A".repeat(MAX_FONT_FAMILY_CHARS),
      },
    );
    expect(
      normalizeFontFamilyInput("A".repeat(MAX_FONT_FAMILY_CHARS + 1)),
    ).toEqual({
      valid: false,
      reason: "too_long",
    });

    for (const hostile of [
      "Inter'; alert(1);",
      'Fira"; color: red',
      '"Inter\'; alert(1);"',
      "'Inter",
      'Inter"',
      "\"Inter'",
      "'Inter\"",
      "\"'Inter'\"",
      "Jet'Brains Mono",
      '"Jet"Brains"',
      '""',
      "''",
      "Mono</script>",
      "Font\nBad",
      "url(https://evil.example)",
      "Inter, , Consolas",
      "---",
    ]) {
      expect(normalizeFontFamilyInput(hostile)).toEqual({
        valid: false,
        reason: "invalid_chars",
      });
      expect(buildCssFontStack(hostile, DEFAULT_CODE_FONT_STACK)).toBe(
        DEFAULT_CODE_FONT_STACK,
      );
    }

    expect(buildCssFontStack("Inter, sans-serif", DEFAULT_UI_FONT_STACK)).toBe(
      `"Inter", sans-serif, ${DEFAULT_UI_FONT_STACK}`,
    );
    expect(buildCssFontStack("MesloLGS NF", DEFAULT_CODE_FONT_STACK)).toBe(
      `"MesloLGS NF", ${DEFAULT_CODE_FONT_STACK}`,
    );
    expect(buildCssFontStack(null, DEFAULT_CODE_FONT_STACK)).toBe(
      DEFAULT_CODE_FONT_STACK,
    );
  });

  test("writes independent UI, code, and terminal typography CSS variables and notifies terminal listeners cleanly", () => {
    const previousDocument = globalThis.document;
    const setProps = new Map<string, string>();
    const received: TerminalTypography[] = [];
    const unsubscribe = subscribeTerminalTypography((next) => {
      received.push(next);
    });
    const fakeDocument = {
      documentElement: {
        style: {
          setProperty(name: string, value: string) {
            setProps.set(name, value);
          },
          getPropertyValue(name: string) {
            return setProps.get(name) ?? "";
          },
          removeProperty(name: string) {
            setProps.delete(name);
          },
        },
      },
    } as unknown as Document;

    Object.defineProperty(globalThis, "document", {
      value: fakeDocument,
      configurable: true,
    });
    try {
      applyTypographyPreferences({
        uiFontSize: 16,
        uiFontFamily: "Inter",
        codeFontSize: 15,
        codeFontFamily: "Fira Code",
        terminalFontSize: 18,
        terminalFontFamily: "MesloLGS NF",
      });
      expect(setProps.get("--ui-font-size")).toBe("16px");
      expect(setProps.get("--ui-font-family")).toBe(
        `"Inter", ${DEFAULT_UI_FONT_STACK}`,
      );
      expect(setProps.get("--code-font-size")).toBe("15px");
      expect(setProps.get("--code-line-height")).toBe("22px");
      expect(setProps.get("--code-font-family")).toBe(
        `"Fira Code", ${DEFAULT_CODE_FONT_STACK}`,
      );
      expect(setProps.get("--terminal-font-size")).toBe("18px");
      expect(setProps.get("--terminal-line-height")).toBe("25px");
      expect(setProps.get("--terminal-font-family")).toBe(
        `"MesloLGS NF", ${DEFAULT_CODE_FONT_STACK}`,
      );
      expect(setProps.has("font-size")).toBe(false);
      expect(received).toEqual([
        {
          fontFamily: `"MesloLGS NF", ${DEFAULT_CODE_FONT_STACK}`,
          fontSize: 18,
          lineHeight: 25,
        },
      ]);

      // Clearing custom font families removes inline overrides so App.css defaults apply smoothly.
      applyTypographyPreferences({
        uiFontSize: 14,
        uiFontFamily: null,
        codeFontSize: 13,
        codeFontFamily: null,
        terminalFontSize: 13,
        terminalFontFamily: null,
      });
      expect(setProps.has("--ui-font-family")).toBe(false);
      expect(setProps.has("--code-font-family")).toBe(false);
      expect(setProps.has("--terminal-font-family")).toBe(false);
      expect(received).toHaveLength(2);
      expect(received[1]).toEqual({
        fontFamily: DEFAULT_CODE_FONT_STACK,
        fontSize: 13,
        lineHeight: 20,
      });

      unsubscribe();
      applyTypographyPreferences({
        uiFontSize: 14,
        codeFontSize: 13,
        terminalFontSize: 13,
      });
      expect(received).toHaveLength(2);
    } finally {
      unsubscribe();
      Object.defineProperty(globalThis, "document", {
        value: previousDocument,
        configurable: true,
      });
    }
  });

  test("useSettingsStore updates typography fields and codeWordWrap independently and rolls back on failure", async () => {
    const patches: Array<Record<string, unknown>> = [];
    installTestTransports({
      shell: {
        updateDesktopSettings: async (patch) => {
          patches.push(patch as Record<string, unknown>);
          return applySettingsPatch(
            useSettingsStore.getState().settings,
            patch,
          );
        },
      },
    });

    await useSettingsStore.getState().setUiFontSize(18);
    await useSettingsStore.getState().setCodeFontSize(12);
    await useSettingsStore.getState().setTerminalFontSize(16);
    await useSettingsStore.getState().setUiFontFamily("  Inter  ");
    await useSettingsStore.getState().setCodeFontFamily("Fira Code");
    await useSettingsStore
      .getState()
      .setTerminalFontFamily("JetBrainsMono Nerd Font");
    await useSettingsStore.getState().setCodeWordWrap(true);

    const current = useSettingsStore.getState().settings;
    expect(current.uiFontSize).toBe(18);
    expect(current.codeFontSize).toBe(12);
    expect(current.terminalFontSize).toBe(16);
    expect(current.uiFontFamily).toBe("Inter");
    expect(current.codeFontFamily).toBe("Fira Code");
    expect(current.terminalFontFamily).toBe("JetBrainsMono Nerd Font");
    expect(current.codeWordWrap).toBe(true);
    expect(current.uiZoomPercent).toBe(100);

    // Invalid font name is rejected locally without hitting host IPC.
    const invalidOk = await useSettingsStore
      .getState()
      .setTerminalFontFamily("Bad'; alert(1)");
    expect(invalidOk).toBe(false);
    expect(useSettingsStore.getState().settings.terminalFontFamily).toBe(
      "JetBrainsMono Nerd Font",
    );
    expect(patches).toHaveLength(7);

    // Empty string clears custom font back to null.
    await useSettingsStore.getState().setTerminalFontFamily("   ");
    expect(useSettingsStore.getState().settings.terminalFontFamily).toBeNull();

    // Persistence error rolls back optimistically applied value.
    installTestTransports({
      shell: {
        updateDesktopSettings: async () => {
          throw createCommandFailure("io_error", "disk full");
        },
      },
    });
    await useSettingsStore.getState().setTerminalFontSize(22);
    expect(useSettingsStore.getState().settings.terminalFontSize).toBe(16);
  });
});
