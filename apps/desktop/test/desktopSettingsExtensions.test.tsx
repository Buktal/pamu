/**
 * Unit tests for desktop settings extensions:
 * outbound proxy URL validation, UI zoom shortcut matching & terminal bubbling,
 * optimistic settings patching, and Settings SSR smoke rendering.
 */

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import { GeneralSettingsSection } from "@/features/settings/general";
import {
  buildOutboundProxySavePayload,
  isValidCustomProxyUrl,
} from "@/features/settings/general/OutboundProxySettingRow";
import {
  filterSettingsNavItems,
  SettingsSidebar,
} from "@/features/settings/SettingsSidebar";
import { SettingsView } from "@/features/settings/SettingsView";
import i18n from "@/i18n";
import { getTerminalBubbledShortcuts, matchAppShortcut } from "@/lib/shortcuts";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

function makeKeyEvent(init: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}): KeyboardEvent {
  return {
    key: init.key,
    ctrlKey: Boolean(init.ctrlKey),
    metaKey: Boolean(init.metaKey),
    shiftKey: Boolean(init.shiftKey),
    altKey: false,
    isComposing: false,
    keyCode: 0,
  } as KeyboardEvent;
}

describe("desktop settings extensions", () => {
  test("validates custom outbound proxy URL schemes and rejects invalid inputs", () => {
    expect(isValidCustomProxyUrl("http://127.0.0.1:7890")).toBe(true);
    expect(isValidCustomProxyUrl("https://proxy.example.com:8443")).toBe(true);
    expect(isValidCustomProxyUrl("socks5://127.0.0.1:1080")).toBe(true);
    expect(isValidCustomProxyUrl("socks5h://127.0.0.1:1080")).toBe(true);

    expect(isValidCustomProxyUrl("")).toBe(false);
    expect(isValidCustomProxyUrl("ftp://127.0.0.1:21")).toBe(false);
    expect(isValidCustomProxyUrl("http://127.0.0.1:7890\nX-Inject: 1")).toBe(
      false,
    );
    expect(isValidCustomProxyUrl("not-a-url")).toBe(false);
  });

  test("matches Mod+=, Mod++, Mod+-, and Mod+0 zoom shortcuts and bubbles them from terminal", () => {
    expect(
      matchAppShortcut(makeKeyEvent({ key: "=", ctrlKey: true }), "windows"),
    ).toBe("zoom-in");
    expect(
      matchAppShortcut(
        makeKeyEvent({ key: "+", ctrlKey: true, shiftKey: true }),
        "windows",
      ),
    ).toBe("zoom-in");
    expect(
      matchAppShortcut(makeKeyEvent({ key: "-", metaKey: true }), "macos"),
    ).toBe("zoom-out");
    expect(
      matchAppShortcut(makeKeyEvent({ key: "0", metaKey: true }), "macos"),
    ).toBe("zoom-reset");

    const bubbled = getTerminalBubbledShortcuts();
    expect(bubbled.has("zoom-in")).toBe(true);
    expect(bubbled.has("zoom-out")).toBe(true);
    expect(bubbled.has("zoom-reset")).toBe(true);
  });

  test("optimistically patches proxy, zoom, dual-track font sizes, tray, editor, and deduplicated disabled skills", () => {
    const updated = applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, {
      closeToTray: true,
      uiZoomPercent: 120,
      uiFontSize: 16,
      codeFontSize: 15,
      preferredExternalEditor: ' "code" ',
      outboundProxy: {
        mode: "custom",
        customUrl: " http://127.0.0.1:7890 ",
        noProxy: " localhost,127.0.0.1 ",
      },
      disabledUserSkills: ["zeta", " alpha ", "zeta", ""],
    });
    expect(updated.closeToTray).toBe(true);
    expect(updated.uiZoomPercent).toBe(120);
    expect(updated.uiFontSize).toBe(16);
    expect(updated.codeFontSize).toBe(15);
    expect(updated.preferredExternalEditor).toBe("code");
    expect(updated.outboundProxy).toEqual({
      mode: "custom",
      customUrl: "http://127.0.0.1:7890",
      noProxy: "localhost,127.0.0.1",
    });
    expect(updated.disabledUserSkills).toEqual(["alpha", "zeta"]);
  });

  test("renders General and Appearance P0 settings controls cleanly", () => {
    const generalHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <GeneralSettingsSection />
      </I18nextProvider>,
    );
    expect(generalHtml).toContain("outbound-proxy-setting-row");
    expect(generalHtml).toContain("external-editor-setting-row");
    expect(generalHtml).toContain("close-to-tray-setting-row");
    const editorSaveTag =
      generalHtml.match(
        /<button[^>]*data-testid="external-editor-save"[^>]*>/,
      )?.[0] ?? "";
    expect(editorSaveTag).toContain('data-variant="outline"');
    expect(editorSaveTag).toContain('disabled=""');

    const appearanceHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SettingsView section="appearance" />
      </I18nextProvider>,
    );
    expect(appearanceHtml).toContain("ui-zoom-setting-row");
    expect(appearanceHtml).toContain("100%");

    const aboutHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SettingsView section="about" />
      </I18nextProvider>,
    );
    expect(aboutHtml).toMatch(
      /data-variant="outline"[^>]*data-testid="about-export-diagnostic-bundle-button"/,
    );
  });

  test("renders each settings sidebar navigation item exactly once across predictable groups", async () => {
    await i18n.changeLanguage("zh-CN");
    const items = filterSettingsNavItems("", (key) => i18n.t(key));
    const ids = items.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);

    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <SettingsSidebar />
        </TooltipProvider>
      </I18nextProvider>,
    );
    for (const id of ids) {
      const matches = html.match(
        new RegExp(`data-testid="settings-nav-${id}"`, "g"),
      );
      expect(matches?.length).toBe(1);
    }
    expect(html).toContain("使用与数据");
    expect(html).not.toContain("数据与备份");
    expect(html).toContain('data-testid="shell-sidebar-header"');
    expect(html).not.toContain("sr-only");
    const backBtnTag =
      html.match(
        /<button[^>]*data-testid="settings-back-to-workspace"[^>]*>/,
      )?.[0] ?? "";
    expect(backBtnTag).toContain("h-8");
    expect(backBtnTag).toContain("px-2.5");
  });

  test("buildOutboundProxySavePayload drops invalid draft customUrl when switching to system or direct", () => {
    expect(
      buildOutboundProxySavePayload({
        nextMode: "system",
        draftCustomUrl: "http://",
        draftNoProxy: " localhost ",
        persistedCustomUrl: "http://127.0.0.1:7890",
      }),
    ).toEqual({
      mode: "system",
      customUrl: "http://127.0.0.1:7890",
      noProxy: "localhost",
    });

    expect(
      buildOutboundProxySavePayload({
        nextMode: "direct",
        draftCustomUrl: "not-a-valid-url",
        draftNoProxy: "",
        persistedCustomUrl: null,
      }),
    ).toEqual({
      mode: "direct",
      customUrl: null,
      noProxy: null,
    });

    expect(
      buildOutboundProxySavePayload({
        nextMode: "custom",
        draftCustomUrl: " http://127.0.0.1:8888 ",
        draftNoProxy: "",
        persistedCustomUrl: null,
      }),
    ).toEqual({
      mode: "custom",
      customUrl: "http://127.0.0.1:8888",
      noProxy: null,
    });
  });
});
