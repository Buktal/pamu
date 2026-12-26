/**
 * Regression tests for shell chrome geometry, zero-shift sidebar header & width across Workspace/Settings,
 * non-duplicated TitleBar/WorkspaceSidePane utility ordering, platform sheet radii, and palette rows.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SettingsSidebar } from "@/features/settings";
import { CommandPaletteEntryRow } from "@/features/shell/command-palette/CommandPaletteRows";
import { ResizableSidebarFrame } from "@/features/shell/ShellSidebarFrame";
import { TitleBar } from "@/features/shell/titlebar/TitleBar";
import { WorkspaceSidePaneView } from "@/features/workspace/pane/WorkspaceSidePane";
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
    sidebarWidth: 264,
    sidePaneOpen: false,
    sidePaneTab: "files",
  });
  useNavigationStore.setState({
    activeView: "home",
    settingsSection: "general",
  });
});

describe("shell chrome, zero-shift sidebar, right pane, and compact palette rows", () => {
  test("SettingsSidebar supports expanded desktop rail and compact 68px icon rail below lg", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={300}>
          <SettingsSidebar />
        </TooltipProvider>
      </I18nextProvider>,
    );

    expect(html).toContain('data-testid="settings-sidebar"');
    expect(html).toContain('data-testid="shell-sidebar-header"');
    expect(html).toContain('data-testid="settings-back-to-workspace"');
    expect(html).toContain("bg-surface");
    expect(html).toContain('data-testid="settings-nav-general"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("max-lg:sr-only");
    expect(html).toContain("pl-3.5");
    expect(html).toContain("pr-2.5");
    expect(html).toContain("max-lg:px-2");
    expect(html).toContain("pamu-scrollbar-hidden");
    expect(html).toContain("max-lg:rounded-xl");
    expect(html).toContain("max-lg:text-foreground");
    expect(html).not.toContain("[scrollbar-gutter:stable]");
    expect(html).toContain('data-testid="settings-search-trigger-compact"');
    expect(html).toContain('data-testid="shell-sidebar-footer"');
    expect(html).toContain('data-testid="sidebar-theme-toggle"');
    expect(html).toContain('data-testid="sidebar-settings-button"');
    expect(html.match(/data-testid="brand-badge"/g)?.length ?? 0).toBe(1);
  });

  test("ResizableSidebarFrame binds Workspace to sidebarWidth and collapses Settings to 68px below lg", () => {
    const settingsFrameHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ResizableSidebarFrame
          open
          resizable={false}
          compactBelowLg
          platform="windows"
        >
          <div>rail</div>
        </ResizableSidebarFrame>
      </I18nextProvider>,
    );
    expect(settingsFrameHtml).toContain('data-testid="sidebar-static-spacer"');
    expect(settingsFrameHtml).toContain("--sidebar-frame-width:264px");
    expect(settingsFrameHtml).toContain("max-lg:w-17");
    expect(settingsFrameHtml).toContain("max-lg:min-w-17");

    const workspaceFrameHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ResizableSidebarFrame open resizable platform="windows">
          <div>rail</div>
        </ResizableSidebarFrame>
      </I18nextProvider>,
    );
    expect(workspaceFrameHtml).toContain('data-testid="sidebar-resize-handle"');
    expect(workspaceFrameHtml).toContain("width:264px");
    expect(workspaceFrameHtml).toContain("min-width:264px;width:264px");
  });

  test("TitleBar orders [?] -> [terminal] -> [|] and hides duplicate [|] when right pane owns it", () => {
    const homeBarHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <TitleBar
            showSidePaneToggle
            showTerminalToggle
            onToggleTerminal={() => {}}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    const helpIdx = homeBarHtml.indexOf(
      'data-testid="titlebar-help-menu-trigger"',
    );
    const terminalIdx = homeBarHtml.indexOf(
      'data-testid="titlebar-toggle-terminal"',
    );
    const sidePaneIdx = homeBarHtml.indexOf(
      'data-testid="titlebar-toggle-side-pane"',
    );
    expect(helpIdx).toBeGreaterThan(-1);
    expect(terminalIdx).toBeGreaterThan(helpIdx);
    expect(sidePaneIdx).toBeGreaterThan(terminalIdx);

    const openSidePaneBarHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <TitleBar
            showSidePaneToggle={false}
            showTerminalToggle
            onToggleTerminal={() => {}}
            hideWindowControls
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(openSidePaneBarHtml).toContain(
      'data-testid="titlebar-help-menu-trigger"',
    );
    expect(openSidePaneBarHtml).toContain(
      'data-testid="titlebar-toggle-terminal"',
    );
    expect(openSidePaneBarHtml).not.toContain(
      'data-testid="titlebar-toggle-side-pane"',
    );

    const shellSource = readFileSync(
      resolve(
        import.meta.dir,
        "../../../../ui/features/shell/DesktopShell.tsx",
      ),
      "utf8",
    );
    expect(shellSource).toContain("ShellTopLeftChrome");
    expect(shellSource).toContain("ShellTopRightChrome");
    expect(shellSource).toContain("showSidePaneToggle={false}");
    expect(shellSource).toContain("hideCollapsedBrandControls");
    expect(shellSource).toContain("hideWindowControls");

    const titleBarSource = readFileSync(
      resolve(
        import.meta.dir,
        "../../../../ui/features/shell/titlebar/TitleBar.tsx",
      ),
      "utf8",
    );
    expect(titleBarSource).toContain("@container/titlebar");
    expect(titleBarSource).toContain(
      'showCollapsedBrandControls && isWindows && "pl-1.5"',
    );
    expect(titleBarSource).toContain("pl-34");
    expect(titleBarSource).toContain("pl-18");
  });

  test("WorkspaceSidePaneView keeps full-width header, icon-md active close toggle, body-only width lock, and platform sheet radii", () => {
    const commonProps = {
      executionRoot: null,
      sidePaneTab: "files" as const,
      activeSidePaneTabId: "files",
      subagentTabs: [],
      sideChatTabs: [],
      browserTabs: [],
      subagentDirectoryThreadId: null,
      onSelectTab: () => {},
      onCloseSubagentTab: () => {},
      onCloseSubagentDirectoryTab: () => {},
      onCloseSideChatTab: () => {},
      onOpenBrowserTab: () => {},
      onCloseBrowserTab: () => {},
      onClosePane: () => {},
    };
    const winPaneHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <WorkspaceSidePaneView {...commonProps} platform="windows" />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(winPaneHtml).toContain("h-12 w-full min-w-0");
    expect(winPaneHtml).toContain("rounded-md");
    expect(winPaneHtml).toContain('data-testid="side-pane-close"');
    expect(winPaneHtml).toContain("bg-selected");
    expect(winPaneHtml).toContain("size-7");
    expect(winPaneHtml).toContain('data-testid="side-pane-body-frame"');
    expect(winPaneHtml).toContain("w-[var(--pamu-pane-locked-width,100%)]");

    const macPaneHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <WorkspaceSidePaneView {...commonProps} platform="macos" />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(macPaneHtml).toContain("shadow-xs rounded-xl");

    const closingPaneHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <WorkspaceSidePaneView
            {...commonProps}
            platform="windows"
            showCloseButton={false}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(closingPaneHtml).not.toContain('data-testid="side-pane-close"');

    const canvasSource = readFileSync(
      resolve(
        import.meta.dir,
        "../../../../ui/features/shell/ShellCanvasLayout.tsx",
      ),
      "utf8",
    );
    expect(canvasSource).not.toContain(
      "w-[var(--pamu-pane-locked-width,100%)]",
    );
    expect(canvasSource).toContain("showCloseButton={false}");
    expect(canvasSource).toContain("showWindowControls={false}");
    expect(canvasSource).toContain("suppressSidePaneAnimation");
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
