/**
 * Unit tests for dual-track UI/code typography preferences (`uiFontSize` / `codeFontSize`).
 * Verifies clamping, root CSS variable updates without mutating root `rem` font-size or WebView zoom,
 * and `useSettingsStore` optimistic patching + failure rollback.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_UI_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MAX_UI_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_UI_FONT_SIZE,
} from "@pamu/contracts";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  applyTypographyPreferences,
  normalizeCodeFontSize,
  normalizeUiFontSize,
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
    document.documentElement.style.removeProperty("--ui-font-size");
    document.documentElement.style.removeProperty("--code-font-size");
    document.documentElement.style.removeProperty("--code-line-height");
    document.documentElement.style.removeProperty("font-size");
  }
});

describe("dual-track typography helpers", () => {
  test("clamps UI and code font sizes to [12, 20] and falls back on non-finite values", () => {
    expect(normalizeUiFontSize(11)).toBe(MIN_UI_FONT_SIZE);
    expect(normalizeUiFontSize(12)).toBe(12);
    expect(normalizeUiFontSize(20)).toBe(20);
    expect(normalizeUiFontSize(21)).toBe(MAX_UI_FONT_SIZE);
    expect(normalizeUiFontSize(Number.NaN)).toBe(DEFAULT_UI_FONT_SIZE);

    expect(normalizeCodeFontSize(11)).toBe(MIN_CODE_FONT_SIZE);
    expect(normalizeCodeFontSize(12)).toBe(12);
    expect(normalizeCodeFontSize(20)).toBe(20);
    expect(normalizeCodeFontSize(21)).toBe(MAX_CODE_FONT_SIZE);
    expect(normalizeCodeFontSize(Number.POSITIVE_INFINITY)).toBe(
      DEFAULT_CODE_FONT_SIZE,
    );
  });

  test("writes --ui-font-size, --code-font-size, and --code-line-height without changing root font-size", () => {
    const previousDocument = globalThis.document;
    const setProps = new Map<string, string>();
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
      applyTypographyPreferences({ uiFontSize: 16, codeFontSize: 15 });
      expect(setProps.get("--ui-font-size")).toBe("16px");
      expect(setProps.get("--code-font-size")).toBe("15px");
      expect(setProps.get("--code-line-height")).toBe("22px");
      expect(setProps.has("font-size")).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "document", {
        value: previousDocument,
        configurable: true,
      });
    }
  });

  test("useSettingsStore updates uiFontSize and codeFontSize independently from uiZoomPercent and rolls back on failure", async () => {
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
    expect(useSettingsStore.getState().settings.uiFontSize).toBe(18);
    expect(useSettingsStore.getState().settings.codeFontSize).toBe(
      DEFAULT_CODE_FONT_SIZE,
    );
    expect(useSettingsStore.getState().settings.uiZoomPercent).toBe(100);

    await useSettingsStore.getState().setCodeFontSize(12);
    expect(useSettingsStore.getState().settings.codeFontSize).toBe(12);
    expect(useSettingsStore.getState().settings.uiFontSize).toBe(18);
    expect(patches).toEqual([{ uiFontSize: 18 }, { codeFontSize: 12 }]);

    installTestTransports({
      shell: {
        updateDesktopSettings: async () => {
          throw createCommandFailure("io_error", "disk full");
        },
      },
    });
    await useSettingsStore.getState().setUiFontSize(20);
    expect(useSettingsStore.getState().settings.uiFontSize).toBe(18);
  });
});
