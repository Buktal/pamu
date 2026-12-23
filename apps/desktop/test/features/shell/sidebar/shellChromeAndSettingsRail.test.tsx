/**
 * Regression tests for shell chrome geometry, responsive settings icon rail accessibility,
 * platform side-pane sheet radius, and compact command palette row styling.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SettingsSidebar } from "@/features/settings";
import { CommandPaletteEntryRow } from "@/features/shell/command-palette/CommandPaletteRows";
import { TitleBar } from "@/features/shell/titlebar/TitleBar";
import { WorkspaceSidePane } from "@/features/workspace/pane";
import i18n from "@/i18n";
import {
  INITIAL_HOST_INFO,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";

afterEach(() => {
  useSettingsStore.setState({ hostInfo: INITIAL_HOST_INFO });
  useLayoutStore.setState({
    sidebarOpen: true,
    sidePaneOpen: false,
    sidePaneTab: "files",
  });
  useNavigationStore.setState({ settingsSection: "general" });
});

describe("shell chrome, responsive settings rail, and compact palette rows", () => {
  test("SettingsSidebar exposes responsive icon-rail classes, screen-reader labels, and active page state", () => {
    useNavigationStore.setState({ settingsSection: "appearance" });
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={300}>
          <SettingsSidebar />
        </TooltipProvider>
      </I18nextProvider>,
    );

    expect(html).toContain('data-testid="settings-sidebar"');
    expect(html).toContain('data-testid="settings-nav-appearance"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("sr-only truncate lg:not-sr-only");
    expect(html).toContain("hidden h-9 rounded-xl border-border");
  });

  test("TitleBar and WorkspaceSidePane render 48px headers and platform-specific sheet radii", () => {
    useSettingsStore.setState({
      hostInfo: { ...INITIAL_HOST_INFO, platform: "windows" },
    });
    const titleBarHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <TitleBar showSidePaneToggle showTerminalToggle />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(titleBarHtml).toContain("h-12");

    const winPaneHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <WorkspaceSidePane executionRoot={null} />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(winPaneHtml).toContain("h-12");
    expect(winPaneHtml).toContain("rounded-md");

    useSettingsStore.setState({
      hostInfo: { ...INITIAL_HOST_INFO, platform: "macos" },
    });
    const macPaneHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <WorkspaceSidePane executionRoot={null} />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(macPaneHtml).toContain("rounded-xl");
  });

  test("CommandPaletteEntryRow renders 32px compact height and unified ShortcutKbd keycaps", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <CommandPaletteEntryRow
          entry={{
            kind: "action",
            id: "toggle-sidebar",
            label: "Toggle Sidebar",
            keywords: ["sidebar"],
            shortcutHint: "Ctrl+B",
            execute: () => {},
          }}
          listboxId="palette"
          linearIndex={0}
          isSelected
          query=""
          onHover={() => {}}
        />
      </I18nextProvider>,
    );
    expect(html).toContain("min-h-8");
    expect(html).toContain('data-slot="kbd"');
    expect(html).toContain("Ctrl+B");
  });
});
