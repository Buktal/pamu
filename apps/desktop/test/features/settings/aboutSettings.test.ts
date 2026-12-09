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
import {
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
  getDesktopSettings,
} from "@/agent/shell";
import { Dialog } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AboutSettingsSectionView } from "@/features/settings/AboutSettingsSection";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import { SettingsView } from "@/features/settings/SettingsView";
import {
  PAMU_PRIVACY_DOC_URL,
  PAMU_THIRD_PARTY_NOTICES_URL,
} from "@/features/shell/diagnostics";
import { AboutDialogBody } from "@/features/shell/titlebar/AboutDialog";
import i18n from "@/i18n";
import {
  type SettingsSection,
  useDialogStore,
  useNavigationStore,
  useNoticeStore,
  useSettingsStore,
} from "@/state";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";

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
    logDir: "C:\\Users\\demo\\AppData\\Local\\Pamu\\logs",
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

// Recursively expands React function components in a rendered tree to locate an element by `data-testid`.
function findByTestId(
  node: ReactNode,
  testId: string,
): ReactElement<Record<string, unknown>> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByTestId(child, testId);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props["data-testid"] === testId) return el;
  if (typeof el.type === "function") {
    const fn = el.type as (props: Record<string, unknown>) => ReactNode;
    let expanded: ReactNode = null;
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(() => {
          expanded = fn(el.props);
          return null;
        }),
      ),
    );
    return findByTestId(expanded, testId);
  }
  return findByTestId(el.props.children as ReactNode, testId);
}

afterEach(() => {
  resetTestTransports();
  useSettingsStore.setState({ settings: DEFAULT_DESKTOP_SETTINGS });
  useNavigationStore.setState({ settingsSection: "general" });
  useDialogStore.setState({ aboutOpen: false, diagnosticBundleOpen: false });
  useNoticeStore.getState().reset();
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
    shouldFail = true;

    const failedOn = await useSettingsStore
      .getState()
      .setAutoCheckUpdates(true);
    expect(sawOptimisticValue).toBe(true);
    expect(failedOn).toBe(false);
    expect(useSettingsStore.getState().settings.autoCheckUpdates).toBe(false);
    expect(useNoticeStore.getState().errorKey).toBe(
      "errors.saveSettingsFailed",
    );
  });
});

describe("AboutSettingsSectionView rendering across updater states", () => {
  const noop = () => {};
  const noopBool = (_checked: boolean) => {};
  const noopUrl = (_url: string) => {};

  test("renders version, packaging badge, release notes link, autoCheckUpdates switch, log dir, and diagnostic slot", async () => {
    const html = await renderInLocale(
      "zh-CN",
      createElement(AboutSettingsSectionView, {
        hostInfo: makeHostInfo(),
        autoCheckUpdates: true,
        updateState: makeUpdateState({
          status: "up-to-date",
          packagingKind: "nsis",
          checkedAt: "2026-11-28T08:00:00Z",
        }),
        actionPending: false,
        desktopHost: true,
        diagnosticActionsSlot: createElement(
          "button",
          { type: "button", "data-testid": "diagnostic-slot-probe" },
          "Export Diagnostic Bundle",
        ),
        onToggleAutoCheckUpdates: noopBool,
        onCheckForUpdates: noop,
        onOpenUpdateDialog: noop,
        onOpenExternalUrl: noopUrl,
        onReportBug: noop,
        onReportUpdateError: noop,
        onOpenLogDir: noop,
      }),
    );

    expect(html).toContain("v0.1.0");
    expect(html).toContain("about-settings-copy-version-button");
    expect(html).not.toContain("Early Preview");
    expect(html).toContain("NSIS");
    expect(html).toContain("当前已是最新版本");
    expect(html).toContain("查看 GitHub Releases");
    expect(html).toContain("about-report-bug-button");
    expect(html).toContain("反馈问题");
    expect(html).toContain("about-auto-check-updates-switch");
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain("about-privacy-doc-button");
    expect(html).toContain("查看隐私说明");
    expect(html).toContain("about-third-party-licenses-button");
    expect(html).toContain("查看许可清单");
    expect(html).toContain("检查更新");
    expect(html).toContain("打开日志目录");
    expect(html).toContain("diagnostic-slot-probe");
  });

  test("renders checking spinner, available update CTA, and error state with Pamu Error ID and retry", async () => {
    const checkingHtml = await renderInLocale(
      "en-US",
      createElement(AboutSettingsSectionView, {
        hostInfo: makeHostInfo({ platform: "macos" }),
        autoCheckUpdates: false,
        updateState: makeUpdateState({
          status: "checking",
          packagingKind: "dmg",
        }),
        actionPending: true,
        desktopHost: true,
        onToggleAutoCheckUpdates: noopBool,
        onCheckForUpdates: noop,
        onOpenUpdateDialog: noop,
        onOpenExternalUrl: noopUrl,
        onReportBug: noop,
        onReportUpdateError: noop,
        onOpenLogDir: noop,
      }),
    );
    expect(checkingHtml).toContain("DMG");
    expect(checkingHtml).toContain("Checking…");
    expect(checkingHtml).toContain('aria-checked="false"');

    const availableHtml = await renderInLocale(
      "zh-CN",
      createElement(AboutSettingsSectionView, {
        hostInfo: makeHostInfo({ platform: "linux" }),
        autoCheckUpdates: true,
        updateState: makeUpdateState({
          status: "available",
          availableVersion: "0.2.0",
          packagingKind: "appimage",
          inAppUpdateSupported: true,
        }),
        actionPending: false,
        desktopHost: true,
        onToggleAutoCheckUpdates: noopBool,
        onCheckForUpdates: noop,
        onOpenUpdateDialog: noop,
        onOpenExternalUrl: noopUrl,
        onReportBug: noop,
        onReportUpdateError: noop,
        onOpenLogDir: noop,
      }),
    );
    expect(availableHtml).toContain("AppImage");
    expect(availableHtml).toContain("发现新版本 v0.2.0");
    expect(availableHtml).toContain("查看更新");

    const errorHtml = await renderInLocale(
      "en-US",
      createElement(AboutSettingsSectionView, {
        hostInfo: makeHostInfo(),
        autoCheckUpdates: true,
        updateState: makeUpdateState({
          status: "error",
          errorContext: "check",
          errorId: "PAMU-CHK-500",
          message: "Manifest fetch timed out",
          canRetry: true,
        }),
        actionPending: false,
        desktopHost: true,
        onToggleAutoCheckUpdates: noopBool,
        onCheckForUpdates: noop,
        onOpenUpdateDialog: noop,
        onOpenExternalUrl: noopUrl,
        onReportBug: noop,
        onReportUpdateError: noop,
        onOpenLogDir: noop,
      }),
    );
    expect(errorHtml).toContain("about-update-error");
    expect(errorHtml).toContain("about-update-error-report-issue");
    expect(errorHtml).toContain("Report issue");
    expect(errorHtml).toContain("PAMU-CHK-500");
    expect(errorHtml).toContain("Manifest fetch timed out");
    expect(errorHtml).toContain("Retry check");
  });

  test("renders Linux .deb manual download guidance when inAppUpdateSupported is false", async () => {
    const debHtml = await renderInLocale(
      "zh-CN",
      createElement(AboutSettingsSectionView, {
        hostInfo: makeHostInfo({
          platform: "linux",
          logDir: "/home/u/.pamu/logs",
        }),
        autoCheckUpdates: true,
        updateState: makeUpdateState({
          status: "available",
          availableVersion: "0.2.0",
          inAppUpdateSupported: false,
          packagingKind: "deb",
          downloadUrl: "https://github.com/Buktal/pamu/releases/tag/v0.2.0",
        }),
        actionPending: false,
        desktopHost: true,
        onToggleAutoCheckUpdates: noopBool,
        onCheckForUpdates: noop,
        onOpenUpdateDialog: noop,
        onOpenExternalUrl: noopUrl,
        onReportBug: noop,
        onReportUpdateError: noop,
        onOpenLogDir: noop,
      }),
    );

    expect(debHtml).toContain("DEB");
    expect(debHtml).toContain("about-deb-manual-guidance");
    expect(debHtml).toContain("前往下载安装包");
  });

  test("invokes onOpenExternalUrl with PRIVACY.md and THIRD-PARTY-NOTICES.md URLs when compliance buttons are clicked", async () => {
    await i18n.changeLanguage("en-US");
    const openedUrls: string[] = [];
    const tree = createElement(AboutSettingsSectionView, {
      hostInfo: makeHostInfo(),
      autoCheckUpdates: true,
      updateState: makeUpdateState(),
      actionPending: false,
      desktopHost: true,
      onToggleAutoCheckUpdates: noopBool,
      onCheckForUpdates: noop,
      onOpenUpdateDialog: noop,
      onOpenExternalUrl: (url) => openedUrls.push(url),
      onReportBug: noop,
      onReportUpdateError: noop,
      onOpenLogDir: noop,
    });

    const privacyBtn = findByTestId(tree, "about-privacy-doc-button");
    const noticesBtn = findByTestId(tree, "about-third-party-licenses-button");
    expect(privacyBtn).not.toBeNull();
    expect(noticesBtn).not.toBeNull();
    if (!privacyBtn || !noticesBtn) return;
    (privacyBtn.props.onClick as () => void)();
    (noticesBtn.props.onClick as () => void)();

    expect(openedUrls).toEqual([
      PAMU_PRIVACY_DOC_URL,
      PAMU_THIRD_PARTY_NOTICES_URL,
    ]);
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
    expect(zhHtml).toContain("about-check-updates-button");
    expect(zhHtml).toContain("查看 GitHub Releases");
    expect(zhHtml).toContain("about-export-diagnostic-bundle-button");
    expect(zhHtml).toContain("导出诊断包");
    expect(zhHtml).toContain("打开日志目录");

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
    expect(enHtml).toContain("about-check-updates-button");
    expect(enHtml).toContain("View GitHub Releases");
    expect(enHtml).toContain("about-export-diagnostic-bundle-button");
    expect(enHtml).toContain("Export diagnostic bundle");
    expect(enHtml).toContain("Open log folder");
  });

  test("TitleBar Help AboutDialog renders Export Diagnostic Bundle alongside Open Log Directory and Go to Settings", async () => {
    const html = await renderInLocale(
      "zh-CN",
      createElement(
        Dialog,
        { open: true },
        createElement(AboutDialogBody, {
          hostInfo: makeHostInfo(),
          onOpenLogDir: () => {},
          onExportDiagnosticBundle: () => {},
          onReportBug: () => {},
          onGoToSettings: () => {},
        }),
      ),
    );
    expect(html).toContain("about-dialog-copy-version-button");
    expect(html).toContain("about-dialog-report-bug-button");
    expect(html).toContain("反馈问题");
    expect(html).not.toContain("Early Preview");
    expect(html).toContain("about-dialog-export-diagnostic-bundle-button");
    expect(html).toContain("导出诊断包");
    expect(html).toContain("打开日志目录");
    expect(html).toContain("前往设置");
  });

  test("matches update, diagnostic bundle, privacy, and license keywords to the about settings section", async () => {
    await i18n.changeLanguage("en-US");
    for (const query of [
      "update",
      "release",
      "bundle",
      "diagnostics",
      "privacy",
      "license",
    ]) {
      const ids = filterSettingsNavItems(query, (key) => i18n.t(key)).map(
        (item) => item.id,
      );
      expect(ids).toContain("about");
    }

    await i18n.changeLanguage("zh-CN");
    for (const query of ["更新", "版本", "诊断包", "导出", "隐私", "许可"]) {
      const ids = filterSettingsNavItems(query, (key) => i18n.t(key)).map(
        (item) => item.id,
      );
      expect(ids).toContain("about");
    }
  });
});
