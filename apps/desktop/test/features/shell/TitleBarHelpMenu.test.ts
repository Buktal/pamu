/**
 * Static-markup and behavior tests for the TitleBar Help dropdown menu
 * (`TitleBarHelpMenuView` / `TitleBarHelpMenuItems` / `resolveHelpMenuUpdateAction`)
 * and the copyable version control (`VersionCopyButton`).
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import React, {
  Children,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import { VersionCopyButton } from "@/components/VersionCopyButton";
import {
  createInitialUpdateState,
  useUpdaterStore,
} from "@/features/settings/updater/updaterStore";
import {
  resolveHelpMenuUpdateAction,
  TitleBarHelpMenu,
  TitleBarHelpMenuItems,
  TitleBarHelpMenuView,
} from "@/features/shell/titlebar/TitleBarHelpMenu";
import i18n from "@/i18n";
import { useDialogStore, useNavigationStore } from "@/state";

// Module-level SSR probe component executing a render callback under React's hook dispatcher.
function RenderProbe({ run }: { run: () => void }) {
  run();
  return null;
}

// Renders a React element under I18nextProvider and TooltipProvider in the requested locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(TooltipProvider, { delay: 0 }, node),
    ),
  );
}

describe("TitleBarHelpMenu", () => {
  const noop = () => {};

  test("renders accessible Help trigger button in TitleBarHelpMenuView", async () => {
    const html = await renderInLocale(
      "zh-CN",
      createElement(TitleBarHelpMenuView, {
        hasLogDir: true,
        onOpenInstallGuide: noop,
        onReportBug: noop,
        onOpenFeatureIdeas: noop,
        onExportDiagnosticBundle: noop,
        onCheckForUpdates: noop,
        onOpenLogDir: noop,
        onOpenAbout: noop,
      }),
    );

    expect(html).toContain('data-testid="titlebar-help-menu-trigger"');
    expect(html).toContain('aria-label="帮助与关于"');
    expect(html).toContain('aria-haspopup="menu"');
  });

  test("renders all 3 grouped menu sections in zh-CN and en-US and disables Open Log Directory when logDir is absent", async () => {
    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(
        DropdownMenu,
        { open: true },
        createElement(TitleBarHelpMenuItems, {
          hasLogDir: true,
          onOpenInstallGuide: noop,
          onReportBug: noop,
          onOpenFeatureIdeas: noop,
          onExportDiagnosticBundle: noop,
          onCheckForUpdates: noop,
          onOpenLogDir: noop,
          onOpenAbout: noop,
        }),
      ),
    );

    expect(zhHtml).toContain('data-slot="dropdown-menu-group"');
    expect(zhHtml).toContain('role="group"');
    expect(zhHtml).toContain('data-testid="help-menu-install-guide"');
    expect(zhHtml).toContain("安装与预览指南");
    expect(zhHtml).toContain('data-testid="help-menu-report-bug"');
    expect(zhHtml).toContain("反馈问题");
    expect(zhHtml).toContain('data-testid="help-menu-feature-ideas"');
    expect(zhHtml).toContain("功能建议");
    expect(zhHtml).toContain('data-testid="help-menu-export-diagnostics"');
    expect(zhHtml).toContain("导出诊断包");
    expect(zhHtml).toContain('data-testid="help-menu-check-updates"');
    expect(zhHtml).toContain("检查更新");
    expect(zhHtml).toContain('data-testid="help-menu-open-log-dir"');
    expect(zhHtml).toContain("打开日志目录");
    expect(zhHtml).toContain('data-testid="help-menu-about"');
    expect(zhHtml).toContain("关于 Pamu");
    expect(zhHtml).not.toContain(
      'data-testid="help-menu-open-log-dir" aria-disabled="true"',
    );

    const enDisabledHtml = await renderInLocale(
      "en-US",
      createElement(
        DropdownMenu,
        { open: true },
        createElement(TitleBarHelpMenuItems, {
          hasLogDir: false,
          onOpenInstallGuide: noop,
          onReportBug: noop,
          onOpenFeatureIdeas: noop,
          onExportDiagnosticBundle: noop,
          onCheckForUpdates: noop,
          onOpenLogDir: noop,
          onOpenAbout: noop,
        }),
      ),
    );

    expect(enDisabledHtml).toContain("Install &amp; preview guide");
    expect(enDisabledHtml).toContain("Report issue");
    expect(enDisabledHtml).toContain("Feature ideas");
    expect(enDisabledHtml).toContain("Export diagnostic bundle");
    expect(enDisabledHtml).toContain("Check for updates");
    expect(enDisabledHtml).toContain("Open log folder");
    expect(enDisabledHtml).toContain("About Pamu");
    expect(enDisabledHtml).toContain('aria-disabled="true"');
  });

  test("resolves Check for Updates action: opens update dialog when actionable, otherwise checks and opens AboutDialog in place", () => {
    expect(resolveHelpMenuUpdateAction("available")).toBe("open-update-dialog");
    expect(resolveHelpMenuUpdateAction("downloading")).toBe(
      "open-update-dialog",
    );
    expect(resolveHelpMenuUpdateAction("downloaded")).toBe(
      "open-update-dialog",
    );
    expect(resolveHelpMenuUpdateAction("preparing")).toBe("open-update-dialog");
    expect(resolveHelpMenuUpdateAction("installing")).toBe(
      "open-update-dialog",
    );

    expect(resolveHelpMenuUpdateAction("idle")).toBe("check-and-open-about");
    expect(resolveHelpMenuUpdateAction("up-to-date")).toBe(
      "check-and-open-about",
    );
    expect(resolveHelpMenuUpdateAction("error")).toBe("check-and-open-about");
    expect(resolveHelpMenuUpdateAction("checking")).toBe("open-about-only");
    expect(resolveHelpMenuUpdateAction("disabled")).toBe("open-about-only");
  });

  test("clicking Check for updates when idle opens AboutDialog in place without leaving active workspace view", () => {
    let checkCalls = 0;
    const origCheck = useUpdaterStore.getState().checkForUpdates;
    useNavigationStore.setState({ activeView: "home", activeThreadId: "th-1" });
    useDialogStore.setState({ aboutOpen: false });
    useUpdaterStore.setState({
      state: { ...createInitialUpdateState(), status: "idle" },
      checkForUpdates: async () => {
        checkCalls += 1;
        return useUpdaterStore.getState().state;
      },
    });

    const syncSpy = spyOn(React, "useSyncExternalStore").mockImplementation(
      (_subscribe, getSnapshot) => getSnapshot(),
    );
    try {
      let rendered: ReactNode = null;
      renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(RenderProbe, {
            run: () => {
              rendered = TitleBarHelpMenu({});
            },
          }),
        ),
      );
      const findOnCheck = (node: ReactNode): (() => void) | null => {
        if (!node || !isValidElement(node)) return null;
        const el = node as ReactElement<Record<string, unknown>>;
        if (typeof el.props.onCheckForUpdates === "function") {
          return el.props.onCheckForUpdates as () => void;
        }
        for (const child of Children.toArray(el.props.children as ReactNode)) {
          const hit = findOnCheck(child);
          if (hit) return hit;
        }
        return null;
      };
      const onCheck = findOnCheck(rendered);
      expect(onCheck).not.toBeNull();
      onCheck?.();

      expect(useDialogStore.getState().aboutOpen).toBe(true);
      expect(useNavigationStore.getState().activeView).toBe("home");
      expect(useNavigationStore.getState().activeThreadId).toBe("th-1");
      expect(checkCalls).toBe(1);
    } finally {
      syncSpy.mockRestore();
      useUpdaterStore.setState({ checkForUpdates: origCheck });
      useDialogStore.setState({ aboutOpen: false });
    }
  });
});

afterEach(() => {
  useDialogStore.setState({ aboutOpen: false });
  useNavigationStore.setState(useNavigationStore.getInitialState(), true);
});

describe("VersionCopyButton", () => {
  test("displays normalized v{version} in monospace tabular-nums without an Early Preview stage badge", async () => {
    const html = await renderInLocale(
      "en-US",
      createElement(VersionCopyButton, {
        version: "0.1.0",
        testId: "copy-version-probe",
      }),
    );

    expect(html).toContain('data-testid="copy-version-probe"');
    expect(html).toContain("v0.1.0");
    expect(html).toContain("font-mono");
    expect(html).toContain("tabular-nums");
    expect(html).toContain('aria-label="Copy version v0.1.0"');
    expect(html).not.toContain("Early Preview");
    expect(html).not.toContain("vv0.1.0");

    const prefixedHtml = await renderInLocale(
      "zh-CN",
      createElement(VersionCopyButton, {
        version: "v0.1.1",
      }),
    );
    expect(prefixedHtml).toContain("v0.1.1");
    expect(prefixedHtml).not.toContain("vv0.1.1");
    expect(prefixedHtml).toContain('aria-label="复制版本号 v0.1.1"');
  });
});
