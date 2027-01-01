/**
 * Tests for update preferences in Settings -> General, Diagnostics & logs in Settings -> Data & backup,
 * `autoCheckUpdates` / `autoDownloadUpdates` persistence via `settingsStore`, in-place `AboutDialogBody`,
 * and SettingsSidebar bilingual keyword search.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  DesktopSettings,
  DesktopUpdateState,
  HostInfo,
} from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createToastCapture } from "#test/support/toastCapture";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { getDesktopSettings } from "@/agent/shell";
import { Dialog } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import { SettingsView } from "@/features/settings/SettingsView";
import { AboutDialogBody } from "@/features/shell/titlebar/AboutDialog";
import i18n from "@/i18n";
import {
  appToast,
  type SettingsSection,
  useDialogStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

// Builds a baseline DesktopUpdateState for deterministic AboutSettingsSection tests.
function makeUpdateState(
  overrides: Partial<DesktopUpdateState> = {},
): DesktopUpdateState {
  return {
    status: "idle",
    currentVersion: "0.1.0",
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: null,
    releaseDate: null,
    downloadUrl: null,
    inAppUpdateSupported: true,
    packagingKind: "nsis",
    checkedAt: null,
    downloadProgress: null,
    messageCode: null,
    message: null,
    errorContext: null,
    errorId: null,
    canRetry: false,
    endpointOverridden: false,
    ...overrides,
  };
}

// Builds a baseline HostInfo snapshot for deterministic AboutSettingsSection tests.
function makeHostInfo(overrides: Partial<HostInfo> = {}): HostInfo {
  return {
    version: "0.1.0",
    platform: "windows",
    logDir: "C:\\Users\\demo\\AppData\\Roaming\\pamu\\logs",
    ...overrides,
  };
}

// Renders a React element under I18nextProvider in the requested locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));
}

afterEach(() => {
  resetTestTransports();
  useSettingsStore.setState({ settings: DEFAULT_DESKTOP_SETTINGS });
  useNavigationStore.setState({ settingsSection: "general" });
  useDialogStore.setState({ aboutOpen: false, diagnosticBundleOpen: false });
  appToast.dismissAll();
});

describe("settingsStore.setAutoCheckUpdates optimistic update and rollback", () => {
  test("persists toggled autoCheckUpdates and rolls back cleanly when host persistence rejects", async () => {
    let persisted: DesktopSettings = DEFAULT_DESKTOP_SETTINGS;
    let shouldFail = false;
    let sawOptimisticValue: boolean | undefined;

    installTestTransports({
      shell: {
        getDesktopSettings: async () => persisted,
        updateDesktopSettings: async (patch) => {
          if (shouldFail) {
            sawOptimisticValue =
              useSettingsStore.getState().settings.autoCheckUpdates;
            throw createCommandFailure(
              "settings_io_error",
              "read-only filesystem",
            );
          }
          persisted = applySettingsPatch(persisted, patch);
          return persisted;
        },
      },
    });

    expect(useSettingsStore.getState().settings.autoCheckUpdates).toBe(true);

    // 1. Toggle off persists cleanly.
    const savedOff = await useSettingsStore
      .getState()
      .setAutoCheckUpdates(false);
    expect(savedOff).toBe(true);
    expect(useSettingsStore.getState().settings.autoCheckUpdates).toBe(false);
    expect((await getDesktopSettings()).autoCheckUpdates).toBe(false);

    // 2. Host failure observes optimistic true, then rolls back to false with errorKey.
    const toast = createToastCapture();
    try {
      shouldFail = true;

      const failedOn = await useSettingsStore
        .getState()
        .setAutoCheckUpdates(true);
      expect(sawOptimisticValue).toBe(true);
      expect(failedOn).toBe(false);
      expect(useSettingsStore.getState().settings.autoCheckUpdates).toBe(false);
      expect(toast.latestError()).toContain("read-only filesystem");
    } finally {
      toast.dispose();
    }
  });

  test("persists toggled autoDownloadUpdates and defaults to false", async () => {
    let persisted: DesktopSettings = DEFAULT_DESKTOP_SETTINGS;
    installTestTransports({
      shell: {
        getDesktopSettings: async () => persisted,
        updateDesktopSettings: async (patch) => {
          persisted = applySettingsPatch(persisted, patch);
          return persisted;
        },
      },
    });

    expect(useSettingsStore.getState().settings.autoDownloadUpdates).toBe(
      false,
    );
    expect(await useSettingsStore.getState().setAutoDownloadUpdates(true)).toBe(
      true,
    );
    expect(useSettingsStore.getState().settings.autoDownloadUpdates).toBe(true);
    expect((await getDesktopSettings()).autoDownloadUpdates).toBe(true);
  });
});

describe("SettingsView General Updates, Data & backup Diagnostics & logs, AboutDialog, and SettingsSidebar keywords", () => {
  test("SettingsView General section renders Updates card with automatic update switches", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    useNavigationStore.setState({ settingsSection: "general" });
    useSettingsStore.setState({
      hostInfo: makeHostInfo(),
      settings: {
        ...DEFAULT_DESKTOP_SETTINGS,
        autoCheckUpdates: true,
        autoDownloadUpdates: false,
      },
    });

    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          TooltipProvider,
          { delay: 0 },
          createElement<{ section?: SettingsSection }>(SettingsView, {
            section: "general",
          }),
        ),
      ),
    );
    expect(zhHtml).toContain("general-updates-card");
    expect(zhHtml).toContain("更新");
    expect(zhHtml).toContain("auto-check-updates-switch");
    expect(zhHtml).toContain("auto-download-updates-switch");
    expect(zhHtml).toContain('aria-checked="true"');

    const enHtml = await renderInLocale(
      "en-US",
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          TooltipProvider,
          { delay: 0 },
          createElement<{ section?: SettingsSection }>(SettingsView, {
            section: "general",
          }),
        ),
      ),
    );
    expect(enHtml).toContain("Updates");
    expect(enHtml).toContain("auto-check-updates-switch");
    expect(enHtml).toContain("auto-download-updates-switch");
  });

  test("SettingsView Data & backup section renders Diagnostics & logs card with export button and log folder row", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    useNavigationStore.setState({ settingsSection: "data-storage" });
    useSettingsStore.setState({
      hostInfo: makeHostInfo(),
      settings: DEFAULT_DESKTOP_SETTINGS,
    });

    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          TooltipProvider,
          { delay: 0 },
          createElement<{ section?: SettingsSection }>(SettingsView, {
            section: "data-storage",
          }),
        ),
      ),
    );
    expect(zhHtml).toContain("diagnostics-and-logs-card");
    expect(zhHtml).toContain("诊断与日志");
    expect(zhHtml).toContain("export-diagnostic-bundle-button");
    expect(zhHtml).toContain("导出诊断包");
    expect(zhHtml).toContain("log-dir-path");
    expect(zhHtml).toContain("copy-log-dir-button");
    expect(zhHtml).toContain("open-log-dir-button");
    expect(zhHtml).toContain("打开目录");

    const enHtml = await renderInLocale(
      "en-US",
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          TooltipProvider,
          { delay: 0 },
          createElement<{ section?: SettingsSection }>(SettingsView, {
            section: "data-storage",
          }),
        ),
      ),
    );
    expect(enHtml).toContain("Diagnostics &amp; logs");
    expect(enHtml).toContain("export-diagnostic-bundle-button");
    expect(enHtml).toContain("Export diagnostic bundle");
    expect(enHtml).toContain("log-dir-path");
    expect(enHtml).toContain("Open folder");
  });

  test("TitleBar Help AboutDialog renders centered identity, update status, and links", async () => {
    const html = await renderInLocale(
      "zh-CN",
      createElement(
        Dialog,
        { open: true },
        createElement(AboutDialogBody, {
          hostInfo: makeHostInfo(),
          updateState: makeUpdateState({ status: "up-to-date" }),
          onCheckForUpdates: () => {},
          onOpenUpdateDialog: () => {},
          onOpenReleases: () => {},
          onReportBug: () => {},
        }),
      ),
    );
    expect(html).toContain("brand-badge");
    expect(html).toContain("about-dialog-copy-version-button");
    expect(html).toContain("about-dialog-check-updates-button");
    expect(html).toContain("about-dialog-releases-button");
    expect(html).toContain("about-dialog-report-bug-button");
    expect(html).toContain("本地 AI 编程智能体工作台");
    expect(html).toContain("当前已是最新版本");
    expect(html).toContain("反馈问题");
    expect(html).not.toContain("Early Preview");
    expect(html).not.toContain("about-dialog-more-settings-button");
    expect(html).not.toContain("about-dialog-export-diagnostic-bundle-button");

    const availableHtml = await renderInLocale(
      "zh-CN",
      createElement(
        Dialog,
        { open: true },
        createElement(AboutDialogBody, {
          hostInfo: makeHostInfo(),
          updateState: makeUpdateState({
            status: "available",
            availableVersion: "0.3.0",
          }),
          onCheckForUpdates: () => {},
          onOpenUpdateDialog: () => {},
          onOpenReleases: () => {},
          onReportBug: () => {},
        }),
      ),
    );
    expect(availableHtml).toContain("about-dialog-view-update-button");
    expect(availableHtml).toContain("发现新版本 v0.3.0");

    const versionOverrideHtml = await renderInLocale(
      "zh-CN",
      createElement(
        Dialog,
        { open: true },
        createElement(AboutDialogBody, {
          hostInfo: makeHostInfo({ version: "0.1.0" }),
          updateState: makeUpdateState({
            status: "idle",
            currentVersion: "0.2.9",
          }),
          onCheckForUpdates: () => {},
          onOpenUpdateDialog: () => {},
          onOpenReleases: () => {},
          onReportBug: () => {},
        }),
      ),
    );
    expect(versionOverrideHtml).toContain("v0.2.9");
    expect(versionOverrideHtml).not.toContain("v0.1.0");

    const preparingHtml = await renderInLocale(
      "zh-CN",
      createElement(
        Dialog,
        { open: true },
        createElement(AboutDialogBody, {
          hostInfo: makeHostInfo(),
          updateState: makeUpdateState({ status: "preparing" }),
          onCheckForUpdates: () => {},
          onOpenUpdateDialog: () => {},
          onOpenReleases: () => {},
          onReportBug: () => {},
        }),
      ),
    );
    expect(preparingHtml).toContain("正在安全结束运行中的任务");
    expect(preparingHtml).toContain("about-dialog-view-update-button");
    expect(preparingHtml).toContain("查看进度");
    expect(preparingHtml).not.toContain("about-dialog-check-updates-button");

    const installingHtml = await renderInLocale(
      "zh-CN",
      createElement(
        Dialog,
        { open: true },
        createElement(AboutDialogBody, {
          hostInfo: makeHostInfo(),
          updateState: makeUpdateState({ status: "installing" }),
          onCheckForUpdates: () => {},
          onOpenUpdateDialog: () => {},
          onOpenReleases: () => {},
          onReportBug: () => {},
        }),
      ),
    );
    expect(installingHtml).toContain("正在启动安装程序");
    expect(installingHtml).toContain("about-dialog-view-update-button");
    expect(installingHtml).toContain("查看进度");
    expect(installingHtml).not.toContain("about-dialog-check-updates-button");

    const downloadErrorHtml = await renderInLocale(
      "zh-CN",
      createElement(
        Dialog,
        { open: true },
        createElement(AboutDialogBody, {
          hostInfo: makeHostInfo(),
          updateState: makeUpdateState({
            status: "error",
            errorContext: "download",
            availableVersion: "0.3.0",
            errorId: "ERR-DL-99",
          }),
          onCheckForUpdates: () => {},
          onOpenUpdateDialog: () => {},
          onOpenReleases: () => {},
          onReportBug: () => {},
        }),
      ),
    );
    expect(downloadErrorHtml).toContain("下载更新失败");
    expect(downloadErrorHtml).not.toContain("检查更新失败");
    expect(downloadErrorHtml).toContain("ERR-DL-99");
    expect(downloadErrorHtml).toContain("about-dialog-view-update-button");
    expect(downloadErrorHtml).toContain("查看更新");

    const checkErrorHtml = await renderInLocale(
      "zh-CN",
      createElement(
        Dialog,
        { open: true },
        createElement(AboutDialogBody, {
          hostInfo: makeHostInfo(),
          updateState: makeUpdateState({
            status: "error",
            errorContext: "check",
            errorId: "ERR-CHK-01",
          }),
          onCheckForUpdates: () => {},
          onOpenUpdateDialog: () => {},
          onOpenReleases: () => {},
          onReportBug: () => {},
        }),
      ),
    );
    expect(checkErrorHtml).toContain("检查更新失败");
    expect(checkErrorHtml).toContain("ERR-CHK-01");
    expect(checkErrorHtml).toContain("about-dialog-check-updates-button");
    expect(checkErrorHtml).toContain("重试检查");
  });

  test("matches update keywords to general and diagnostic bundle/log keywords to data-storage", async () => {
    await i18n.changeLanguage("en-US");
    for (const query of ["update", "updates"]) {
      const ids = filterSettingsNavItems(query, (key) => i18n.t(key)).map(
        (item) => item.id,
      );
      expect(ids).toContain("general");
    }
    for (const query of ["bundle", "diagnostics", "log"]) {
      const ids = filterSettingsNavItems(query, (key) => i18n.t(key)).map(
        (item) => item.id,
      );
      expect(ids).toContain("data-storage");
    }

    await i18n.changeLanguage("zh-CN");
    for (const query of ["更新", "自动更新"]) {
      const ids = filterSettingsNavItems(query, (key) => i18n.t(key)).map(
        (item) => item.id,
      );
      expect(ids).toContain("general");
    }
    for (const query of ["诊断包", "日志"]) {
      const ids = filterSettingsNavItems(query, (key) => i18n.t(key)).map(
        (item) => item.id,
      );
      expect(ids).toContain("data-storage");
    }
  });
});
