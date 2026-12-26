/**
 * Tests for Settings -> About (`AboutSettingsSectionView`), `autoCheckUpdates`
 * optimistic toggle & rollback via `settingsStore`, manual update check states,
 * Linux `.deb` manual download guidance, and SettingsSidebar keyword search.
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
import {
  AboutSettingsSectionView,
  type AboutSettingsSectionViewProps,
} from "@/features/settings/AboutSettingsSection";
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

  test("persists toggled autoDownloadAndInstallUpdates and defaults to false", async () => {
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

    expect(
      useSettingsStore.getState().settings.autoDownloadAndInstallUpdates,
    ).toBe(false);
    expect(
      await useSettingsStore.getState().setAutoDownloadAndInstallUpdates(true),
    ).toBe(true);
    expect(
      useSettingsStore.getState().settings.autoDownloadAndInstallUpdates,
    ).toBe(true);
    expect((await getDesktopSettings()).autoDownloadAndInstallUpdates).toBe(
      true,
    );
  });
});

describe("AboutSettingsSectionView rendering across updater states", () => {
  const noop = () => {};
  const noopBool = (_checked: boolean) => {};
  const noopUrl = (_url: string) => {};

  const renderAboutView = (
    locale: "zh-CN" | "en-US",
    overrides: Partial<AboutSettingsSectionViewProps> = {},
  ) =>
    renderInLocale(
      locale,
      createElement(AboutSettingsSectionView, {
        hostInfo: makeHostInfo(),
        autoCheckUpdates: true,
        autoDownloadAndInstallUpdates: false,
        updateState: makeUpdateState({ status: "up-to-date" }),
        actionPending: false,
        desktopHost: true,
        onToggleAutoCheckUpdates: noopBool,
        onToggleAutoDownloadAndInstallUpdates: noopBool,
        onCheckForUpdates: noop,
        onOpenUpdateDialog: noop,
        onOpenExternalUrl: noopUrl,
        onReportBug: noop,
        onReportUpdateError: noop,
        onOpenLogDir: noop,
        ...overrides,
      }),
    );

  test("renders version, packaging badge, release notes link, autoCheckUpdates switch, log dir, and diagnostic slot", async () => {
    const html = await renderAboutView("zh-CN", {
      updateState: makeUpdateState({
        status: "up-to-date",
        packagingKind: "nsis",
        checkedAt: "2026-11-28T08:00:00Z",
      }),
      diagnosticActionsSlot: createElement(
        "button",
        { type: "button", "data-testid": "diagnostic-slot-probe" },
        "Export Diagnostic Bundle",
      ),
    });

    expect(html).toContain("v0.1.0");
    expect(html).toContain("about-settings-copy-version-button");
    expect(html).not.toContain("Early Preview");
    expect(html).not.toContain(">NSIS<");
    expect(html).toContain("版本与更新");
    expect(html).toContain("诊断与日志");
    expect(html).toContain("支持与反馈");
    expect(html).toContain("当前已是最新版本");
    expect(html).toContain("查看说明");
    expect(html).toContain("about-report-bug-button");
    expect(html).toContain("反馈问题");
    expect(html).toContain("about-auto-check-updates-switch");
    expect(html).toContain("about-auto-download-updates-switch");
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain("检查更新");
    expect(html).toContain("about-log-dir-path");
    expect(html).toContain("about-copy-log-dir-button");
    expect(html).toContain("about-open-log-dir-button");
    expect(html).toContain("打开目录");
    expect(html).toContain("diagnostic-slot-probe");
    const headerBlock =
      html.match(/<header[^>]*>[\s\S]*?<\/header>/)?.[0] ?? "";
    expect(headerBlock).not.toContain("diagnostic-slot-probe");
  });

  test("renders checking spinner, available update CTA, and error state with Pamu Error ID and retry", async () => {
    const checkingHtml = await renderAboutView("en-US", {
      hostInfo: makeHostInfo({ platform: "macos" }),
      autoCheckUpdates: false,
      autoDownloadAndInstallUpdates: true,
      updateState: makeUpdateState({
        status: "checking",
        packagingKind: "dmg",
      }),
      actionPending: true,
    });
    expect(checkingHtml).not.toContain(">DMG<");
    expect(checkingHtml).toContain("Checking…");
    expect(checkingHtml).toContain('aria-checked="false"');
    expect(checkingHtml).toMatch(
      /data-testid="about-auto-download-updates-switch"[^>]*disabled=""|disabled=""[^>]*data-testid="about-auto-download-updates-switch"/,
    );

    const availableHtml = await renderAboutView("zh-CN", {
      hostInfo: makeHostInfo({ platform: "linux" }),
      autoDownloadAndInstallUpdates: true,
      updateState: makeUpdateState({
        status: "available",
        availableVersion: "0.2.0",
        packagingKind: "appimage",
        inAppUpdateSupported: true,
      }),
    });
    expect(availableHtml).toContain("AppImage");
    expect(availableHtml).toContain("发现新版本 v0.2.0");
    expect(availableHtml).toContain("查看更新");

    const errorHtml = await renderAboutView("en-US", {
      updateState: makeUpdateState({
        status: "error",
        errorContext: "check",
        errorId: "PAMU-CHK-500",
        message: "Manifest fetch timed out",
        canRetry: true,
      }),
    });
    expect(errorHtml).toContain("about-update-error");
    expect(errorHtml).toContain("about-update-error-report-issue");
    expect(errorHtml).toContain("Report issue");
    expect(errorHtml).toContain("PAMU-CHK-500");
    expect(errorHtml).toContain("Manifest fetch timed out");
    expect(errorHtml).toContain("Retry check");
  });

  test("renders Linux .deb manual download guidance when inAppUpdateSupported is false", async () => {
    const debHtml = await renderAboutView("zh-CN", {
      hostInfo: makeHostInfo({
        platform: "linux",
        logDir: "/home/u/.pamu/logs",
      }),
      updateState: makeUpdateState({
        status: "available",
        availableVersion: "0.2.0",
        inAppUpdateSupported: false,
        packagingKind: "deb",
        downloadUrl: "https://github.com/Buktal/pamu/releases/tag/v0.2.0",
      }),
    });

    expect(debHtml).toContain("DEB");
    expect(debHtml).toContain("about-deb-manual-guidance");
    expect(debHtml).toContain("前往下载安装包");
  });

  test("omits the decorative Dev badge when running a healthy dev build", async () => {
    const devHtml = await renderAboutView("zh-CN", {
      updateState: makeUpdateState({
        status: "up-to-date",
        packagingKind: "dev",
      }),
    });

    expect(devHtml).not.toContain(">Dev<");
  });

  test("highlights the version row when searching for 版本", async () => {
    const html = await renderAboutView("zh-CN", { searchQuery: "版本" });

    expect(html).toMatch(
      /data-testid="about-version-row"[^>]*data-highlighted="true"|data-highlighted="true"[^>]*data-testid="about-version-row"/,
    );
  });
});

describe("SettingsView integrated About acceptance & SettingsSidebar About keywords", () => {
  test("SettingsView About section mounts BOTH AboutSettingsSection updater controls AND Export Diagnostic Bundle action", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    useNavigationStore.setState({ settingsSection: "about" });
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
            section: "about",
          }),
        ),
      ),
    );
    expect(zhHtml).toContain("about-auto-check-updates-switch");
    expect(zhHtml).toContain("about-auto-download-updates-switch");
    expect(zhHtml).toContain("about-check-updates-button");
    expect(zhHtml).toContain("查看说明");
    expect(zhHtml).toContain("about-export-diagnostic-bundle-button");
    expect(zhHtml).toContain("导出诊断包");
    expect(zhHtml).toContain("打开目录");
    const zhHeader = zhHtml.match(/<header[^>]*>[\s\S]*?<\/header>/)?.[0] ?? "";
    expect(zhHeader).not.toContain("about-export-diagnostic-bundle-button");

    const enHtml = await renderInLocale(
      "en-US",
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          TooltipProvider,
          { delay: 0 },
          createElement<{ section?: SettingsSection }>(SettingsView, {
            section: "about",
          }),
        ),
      ),
    );
    expect(enHtml).toContain("about-auto-check-updates-switch");
    expect(enHtml).toContain("about-auto-download-updates-switch");
    expect(enHtml).toContain("about-check-updates-button");
    expect(enHtml).toContain("View releases");
    expect(enHtml).toContain("about-export-diagnostic-bundle-button");
    expect(enHtml).toContain("Export diagnostic bundle");
    expect(enHtml).toContain("Open folder");
    expect(enHtml).toContain("Report issue");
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

  test("matches update and diagnostic bundle keywords to the about settings section", async () => {
    await i18n.changeLanguage("en-US");
    for (const query of ["update", "release", "bundle", "diagnostics"]) {
      const ids = filterSettingsNavItems(query, (key) => i18n.t(key)).map(
        (item) => item.id,
      );
      expect(ids).toContain("about");
    }

    await i18n.changeLanguage("zh-CN");
    for (const query of ["更新", "版本", "诊断包", "导出"]) {
      const ids = filterSettingsNavItems(query, (key) => i18n.t(key)).map(
        (item) => item.id,
      );
      expect(ids).toContain("about");
    }
  });
});
