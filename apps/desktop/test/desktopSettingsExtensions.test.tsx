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
} from "@/features/settings/general/outboundProxySetting";
import {
  filterSettingsNavItems,
  SettingsSidebar,
} from "@/features/settings/SettingsSidebar";
import { SettingsView } from "@/features/settings/SettingsView";
import { ShortcutRowItem } from "@/features/settings/ShortcutsSettingsSection";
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
    expect(isValidCustomProxyUrl("127.0.0.1:7890")).toBe(true);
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
      username: null,
      passwordSecretRef: null,
    });
    expect(updated.disabledUserSkills).toEqual(["alpha", "zeta"]);

    // Full-replace non-secret proxy fields while keeping 3-state password semantics (keep / clear / set).
    const seededProxy = {
      ...updated,
      outboundProxy: {
        mode: "custom" as const,
        customUrl: "http://127.0.0.1:7890",
        noProxy: "localhost",
        username: "corp-user",
        passwordSecretRef: "sec_proxy_existing",
      },
    };
    const keptSecret = applySettingsPatch(seededProxy, {
      outboundProxy: { mode: "direct" },
    });
    expect(keptSecret.outboundProxy).toEqual({
      mode: "direct",
      customUrl: null,
      noProxy: null,
      username: null,
      passwordSecretRef: "sec_proxy_existing",
    });
    const clearedNull = applySettingsPatch(seededProxy, {
      outboundProxy: {
        mode: "custom",
        customUrl: "http://127.0.0.1:7890",
        password: null,
      },
    });
    expect(clearedNull.outboundProxy.passwordSecretRef).toBeNull();
    const clearedEmpty = applySettingsPatch(seededProxy, {
      outboundProxy: {
        mode: "custom",
        customUrl: "http://127.0.0.1:7890",
        password: "",
      },
    });
    expect(clearedEmpty.outboundProxy.passwordSecretRef).toBeNull();
  });

  test("renders General, Appearance, Shortcuts, and DataStorage with bare headers, dropdowns, subtle descriptions, and overscroll lock", async () => {
    await i18n.changeLanguage("zh-CN");
    const generalHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <GeneralSettingsSection />
      </I18nextProvider>,
    );
    expect(generalHtml).toContain("outbound-proxy-setting-row");
    expect(generalHtml).toContain("outbound-proxy-mode-select");
    expect(generalHtml).toContain("terminal-shell-preset-trigger");
    expect(generalHtml).not.toContain("terminal-shell-input");
    expect(generalHtml).toContain("terminal-shell-browse");
    expect(generalHtml).not.toContain("external-editor-setting-row");
    expect(generalHtml).not.toContain("external-editor-preset-select");
    expect(generalHtml).toContain("close-to-tray-setting-row");
    expect(generalHtml).toContain("worktrees-directory-browse");
    expect(generalHtml).toContain(".pamu/worktrees");
    expect(generalHtml).not.toContain("语言、网络和常用工具。");
    expect(generalHtml).not.toContain("常规与网络");
    expect(generalHtml).not.toContain("默认工具与目录");
    expect(generalHtml).toContain("text-subtle-foreground");
    expect(generalHtml).toContain('role="combobox"');
    const langIdx = generalHtml.indexOf("language-setting-control");
    const shellIdx = generalHtml.indexOf("settings-terminal-shell-row");
    const proxyIdx = generalHtml.indexOf("outbound-proxy-setting-row");
    const trayIdx = generalHtml.indexOf("close-to-tray-setting-row");
    const worktreesIdx = generalHtml.indexOf(
      "settings-worktrees-directory-row",
    );
    expect(langIdx).toBeGreaterThan(-1);
    expect(shellIdx).toBeGreaterThan(langIdx);
    expect(proxyIdx).toBeGreaterThan(shellIdx);
    expect(trayIdx).toBeGreaterThan(proxyIdx);
    expect(worktreesIdx).toBeGreaterThan(trayIdx);

    const appearanceHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SettingsView section="appearance" />
      </I18nextProvider>,
    );
    expect(appearanceHtml).toContain("ui-zoom-setting-row");
    expect(appearanceHtml).toContain("ui-zoom-control");
    expect(appearanceHtml).toContain("100%");
    expect(appearanceHtml).not.toContain("ui-zoom-decrease-button");
    expect(appearanceHtml).not.toContain("ui-zoom-increase-button");
    expect(appearanceHtml).toContain("code-preview-light");
    expect(appearanceHtml).toContain("code-preview-dark");
    expect(appearanceHtml).toContain("GitHub Light");
    expect(appearanceHtml).toContain("GitHub Dark");
    expect(appearanceHtml).not.toContain("主题、字号和缩放。");
    expect(appearanceHtml).not.toContain("<h2");
    expect(appearanceHtml).toContain("overflow-x-hidden");
    expect(appearanceHtml).toContain("overscroll-x-none");
    expect(appearanceHtml).toContain("theme-setting-control");
    expect(appearanceHtml).toContain("text-subtle-foreground");
    const themeIdx = appearanceHtml.indexOf("theme-setting-row");
    const uiFontIdx = appearanceHtml.indexOf("ui-font-size-setting-row");
    const zoomIdx = appearanceHtml.indexOf("ui-zoom-setting-row");
    const codeFontIdx = appearanceHtml.indexOf("code-font-size-setting-row");
    const previewIdx = appearanceHtml.indexOf("code-font-size-preview");
    expect(themeIdx).toBeGreaterThan(-1);
    expect(uiFontIdx).toBeGreaterThan(themeIdx);
    expect(zoomIdx).toBeGreaterThan(uiFontIdx);
    expect(codeFontIdx).toBeGreaterThan(zoomIdx);
    expect(previewIdx).toBeGreaterThan(codeFontIdx);

    const shortcutsHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SettingsView section="shortcuts" />
      </I18nextProvider>,
    );
    expect(shortcutsHtml).not.toContain("全局、对话与终端操作的快捷键参考。");
    expect(shortcutsHtml).not.toContain("<h2");
    expect(shortcutsHtml).toContain("全局");
    expect(shortcutsHtml).toContain("对话与输入");
    expect(shortcutsHtml).toContain("shortcut-row-composer-send");
    expect(shortcutsHtml).toContain("shortcut-row-composer-newline");
    expect(shortcutsHtml).toContain("composer-send-key-control");
    expect(shortcutsHtml).toContain("shortcuts-reset-all-button");
    expect(shortcutsHtml).toContain("shortcut-record-search-threads");
    expect(shortcutsHtml).not.toContain("shortcut-record-close-view");
    expect(shortcutsHtml).toContain("lg:grid-cols-2");
    expect(shortcutsHtml).toContain("pamu-kbd");

    const aboutHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SettingsView section="about" />
      </I18nextProvider>,
    );
    expect(aboutHtml).not.toContain("版本信息、更新检查与诊断导出。");
    expect(aboutHtml).toContain("版本与更新");
    expect(aboutHtml).toContain("诊断与日志");
    expect(aboutHtml).toContain("支持与反馈");
    expect(aboutHtml).toContain("text-subtle-foreground");
    const aboutHeader =
      aboutHtml.match(/<header[^>]*>[\s\S]*?<\/header>/)?.[0] ?? "";
    expect(aboutHeader).not.toContain("<button");
    expect(aboutHtml).toMatch(
      /data-variant="outline"[^>]*data-testid="about-export-diagnostic-bundle-button"/,
    );

    const storageHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SettingsView section="data-storage" />
      </I18nextProvider>,
    );
    expect(storageHtml).toContain("备份与导入");
    expect(storageHtml).toContain("清理与重置");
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
    expect(html).toContain("数据与统计");
    expect(html).not.toContain("使用与数据");
    expect(html).toContain('data-testid="shell-sidebar-header"');
    expect(html).toContain('data-compact="false"');
    const backBtnTag =
      html.match(
        /<button[^>]*data-testid="settings-back-to-workspace"[^>]*>/,
      )?.[0] ?? "";
    expect(backBtnTag).toContain("h-8");
    expect(backBtnTag).toContain("px-2.5");
    expect(backBtnTag).toContain("bg-surface");

    const compactHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <SettingsSidebar compact />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(compactHtml).toContain('data-compact="true"');
    expect(compactHtml).toContain("sr-only");
    expect(compactHtml).toContain("size-10");
  });

  test("exposes shortcut recorder ARIA state, reset labels, Lock role=img, polite live region, and localized Esc cancel hints", async () => {
    await i18n.changeLanguage("en-US");
    const enHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SettingsView section="shortcuts" />
      </I18nextProvider>,
    );
    expect(enHtml).toContain('role="status"');
    expect(enHtml).toContain('aria-live="polite"');
    expect(enHtml).toContain('aria-atomic="true"');
    expect(enHtml).toContain('data-testid="shortcut-recorder-status"');
    expect(enHtml).toMatch(
      /<button[^>]*data-testid="shortcut-record-search-threads"[^>]*aria-pressed="false"[^>]*aria-label="Edit Search chats shortcut"/,
    );
    expect(enHtml).toMatch(
      /<svg[^>]*role="img"[^>]*aria-label="System shortcut locked"/,
    );

    const enModifiedHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ShortcutRowItem
          row={{
            id: "search-threads",
            shortcutId: "search-threads",
            label: "Search chats",
            keys: ["Ctrl", "Shift", "P"],
            rebindable: true,
            modified: true,
          }}
          isRecording={false}
          errorMessage={null}
          onStartRecording={() => {}}
          onResetRow={() => {}}
        />
      </I18nextProvider>,
    );
    expect(enModifiedHtml).toMatch(
      /<button[^>]*data-testid="shortcut-reset-search-threads"[^>]*aria-label="Reset Search chats shortcut"/,
    );

    const enRecordingHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ShortcutRowItem
          row={{
            id: "search-threads",
            shortcutId: "search-threads",
            label: "Search chats",
            keys: ["Ctrl", "K"],
            rebindable: true,
          }}
          isRecording={true}
          errorMessage={null}
          onStartRecording={() => {}}
          onResetRow={() => {}}
        />
      </I18nextProvider>,
    );
    expect(enRecordingHtml).toMatch(
      /<button[^>]*data-testid="shortcut-record-search-threads"[^>]*aria-pressed="true"[^>]*aria-label="Recording Search chats shortcut\. Press new keys or Escape to cancel"/,
    );
    expect(enRecordingHtml).toContain("Press keys... (Esc to cancel)");
    expect(
      i18n.t("settings.shortcutStatusRecording", { action: "Search chats" }),
    ).toContain("Tab");

    await i18n.changeLanguage("zh-CN");
    const zhHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SettingsView section="shortcuts" />
      </I18nextProvider>,
    );
    expect(zhHtml).toMatch(
      /<button[^>]*data-testid="shortcut-record-search-threads"[^>]*aria-pressed="false"[^>]*aria-label="编辑「搜索对话」快捷键"/,
    );
    expect(zhHtml).toMatch(
      /<svg[^>]*role="img"[^>]*aria-label="系统快捷键已锁定"/,
    );

    const zhModifiedHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ShortcutRowItem
          row={{
            id: "search-threads",
            shortcutId: "search-threads",
            label: "搜索对话",
            keys: ["Ctrl", "Shift", "P"],
            rebindable: true,
            modified: true,
          }}
          isRecording={false}
          errorMessage={null}
          onStartRecording={() => {}}
          onResetRow={() => {}}
        />
      </I18nextProvider>,
    );
    expect(zhModifiedHtml).toMatch(
      /<button[^>]*data-testid="shortcut-reset-search-threads"[^>]*aria-label="重置「搜索对话」快捷键"/,
    );

    const zhRecordingHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ShortcutRowItem
          row={{
            id: "search-threads",
            shortcutId: "search-threads",
            label: "搜索对话",
            keys: ["Ctrl", "K"],
            rebindable: true,
          }}
          isRecording={true}
          errorMessage={null}
          onStartRecording={() => {}}
          onResetRow={() => {}}
        />
      </I18nextProvider>,
    );
    expect(zhRecordingHtml).toMatch(
      /<button[^>]*data-testid="shortcut-record-search-threads"[^>]*aria-pressed="true"[^>]*aria-label="正在录制「搜索对话」快捷键，请按下新快捷键，或按 Esc 取消"/,
    );
    expect(zhRecordingHtml).toContain("请按下快捷键...（按 Esc 取消）");
    expect(
      i18n.t("settings.shortcutStatusRecording", { action: "搜索对话" }),
    ).toContain("Tab");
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
      username: null,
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
      username: null,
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
      username: null,
    });
  });
});
