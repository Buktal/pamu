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
  resolveSettingsSidebarCompact,
  SETTINGS_COMPACT_RAIL_QUERY,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
  WORKSPACE_LAYOUT_CONSTRAINTS,
} from "@/state";

afterEach(() => {
  useSettingsStore.setState({ hostInfo: INITIAL_HOST_INFO });
  useLayoutStore.setState({
    sidebarOpen: true,
    sidebarWidth: 264,
    sidePaneOpen: false,
    settingsSidebarCompactOverride: null,
  });
  useNavigationStore.setState({
    activeView: "home",
    settingsSection: "general",
  });
});

describe("shell chrome, zero-shift sidebar, right pane, and compact palette rows", () => {
  test("SettingsSidebar renders expanded desktop rail and compact 68px icon rail explicitly", () => {
    const expandedHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={300}>
          <SettingsSidebar compact={false} />
        </TooltipProvider>
      </I18nextProvider>,
    );

    expect(expandedHtml).toContain('data-testid="settings-sidebar"');
    expect(expandedHtml).toContain('data-compact="false"');
    expect(expandedHtml).toContain('data-testid="shell-sidebar-header"');
    expect(expandedHtml).toContain('data-testid="settings-back-to-workspace"');
    expect(expandedHtml).toContain("bg-surface");
    expect(expandedHtml).toContain('data-testid="settings-nav-general"');
    expect(expandedHtml).toContain('aria-current="page"');
    expect(expandedHtml).toContain("pl-3.5");
    expect(expandedHtml).toContain("pr-2.5");
    expect(expandedHtml).toContain("pamu-scrollbar-hidden");
    expect(expandedHtml).not.toContain("[scrollbar-gutter:stable]");
    expect(expandedHtml).not.toContain(
      'data-testid="settings-search-trigger-compact"',
    );
    expect(expandedHtml).toContain('data-testid="shell-sidebar-footer"');
    expect(expandedHtml).toContain('data-testid="sidebar-theme-toggle"');
    expect(expandedHtml).toContain('data-testid="sidebar-settings-button"');
    expect(expandedHtml.match(/data-testid="brand-badge"/g)?.length ?? 0).toBe(
      1,
    );

    const compactHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={300}>
          <SettingsSidebar compact />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(compactHtml).toContain('data-compact="true"');
    expect(compactHtml).toContain("sr-only");
    expect(compactHtml).toContain("px-2");
    expect(compactHtml).toContain("rounded-xl");
    expect(compactHtml).toContain("text-foreground");
    expect(compactHtml).toContain(
      'data-testid="settings-search-trigger-compact"',
    );
    expect(compactHtml).not.toContain('data-testid="shell-sidebar-footer"');
  });

  test("Settings compact rail breakpoint is 1120px and supports manual toggle overrides", () => {
    expect(WORKSPACE_LAYOUT_CONSTRAINTS.settingsCompactRailBreakpoint).toBe(
      1120,
    );
    expect(SETTINGS_COMPACT_RAIL_QUERY).toBe("(max-width: 1119px)");
    expect(resolveSettingsSidebarCompact(null, true)).toBe(true);
    expect(resolveSettingsSidebarCompact(null, false)).toBe(false);
    expect(resolveSettingsSidebarCompact(false, true)).toBe(false);
    expect(resolveSettingsSidebarCompact(true, false)).toBe(true);

    useLayoutStore.getState().toggleSettingsSidebarCompact(true);
    expect(useLayoutStore.getState().settingsSidebarCompactOverride).toBe(
      false,
    );
    useLayoutStore.getState().toggleSettingsSidebarCompact(true);
    expect(useLayoutStore.getState().settingsSidebarCompactOverride).toBe(true);
    useLayoutStore.getState().setSettingsSidebarCompactOverride(null);
    expect(useLayoutStore.getState().settingsSidebarCompactOverride).toBeNull();
  });

  test("ResizableSidebarFrame binds Workspace to sidebarWidth and Settings compact mode to 68px", () => {
    const settingsCompactHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ResizableSidebarFrame
          open
          resizable={false}
          compact
          platform="windows"
        >
          <div>rail</div>
        </ResizableSidebarFrame>
      </I18nextProvider>,
    );
    expect(settingsCompactHtml).toContain(
      'data-testid="sidebar-static-spacer"',
    );
    expect(settingsCompactHtml).toContain('data-compact="true"');
    expect(settingsCompactHtml).toContain("width:68px");
    expect(settingsCompactHtml).toContain("min-width:68px;width:68px");

    const settingsExpandedHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ResizableSidebarFrame
          open
          resizable={false}
          compact={false}
          platform="windows"
        >
          <div>rail</div>
        </ResizableSidebarFrame>
      </I18nextProvider>,
    );
    expect(settingsExpandedHtml).toContain(
      'data-testid="sidebar-static-spacer"',
    );
    expect(settingsExpandedHtml).not.toContain('data-compact="true"');
    expect(settingsExpandedHtml).toContain("width:264px");
    expect(settingsExpandedHtml).toContain("min-width:264px;width:264px");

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
    expect(titleBarSource).toContain("resolveLeftHeaderReserveClass");
    const headerReserveSource = readFileSync(
      resolve(
        import.meta.dir,
        "../../../../ui/components/shell-chrome/headerReserve.ts",
      ),
      "utf8",
    );
    expect(headerReserveSource).toContain("pl-36");
    expect(headerReserveSource).toContain("pl-18");
  });

  test("WorkspaceSidePaneView keeps full-width header, icon-md active close toggle, body-only width lock, and platform sheet radii", () => {
    const commonProps = {
      executionRoot: null,
      activeSidePaneTabId: "new-tab",
      sidePaneTabOrder: [],
      fileTabs: [],
      diffTabs: [],
      recentClosedTabs: [],
      subagentTabs: [],
      sideChatTabs: [],
      browserTabs: [],
      subagentDirectoryThreadId: null,
      builtinTabOpenedAt: {},
      sidePaneFullView: false,
      onSelectTab: () => {},
      onOpenNewTabLauncher: () => {},
      onCloseTab: () => {},
      onCloseOtherTabs: () => {},
      onCloseAllTabs: () => {},
      onReopenClosedTab: () => {},
      onToggleFullView: () => {},
      onReturnToConversation: () => {},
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
    expect(winPaneHtml).toContain('data-testid="side-pane-tab-overview"');
    expect(winPaneHtml).toContain('data-testid="side-pane-full-view-toggle"');
    expect(winPaneHtml).toContain('data-testid="side-pane-new-tab-button"');
    expect(winPaneHtml).toContain("bg-selected");
    expect(winPaneHtml).toContain("size-7");
    expect(winPaneHtml).toContain('data-testid="side-pane-body-frame"');
    expect(winPaneHtml).toContain("w-[var(--pamu-pane-locked-width,100%)]");

    const macPaneHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <WorkspaceSidePaneView
            {...commonProps}
            platform="macos"
            reservedLeftSlot="toggle-and-new"
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(macPaneHtml).toContain("rounded-xl");
    expect(macPaneHtml).toContain("pl-36");

    const winFullViewPaneHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <WorkspaceSidePaneView
            {...commonProps}
            platform="windows"
            sidePaneFullView
            reservedLeftSlot="toggle-and-new"
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(winFullViewPaneHtml).toContain("pl-18");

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
    const sidePaneContentSource = readFileSync(
      resolve(
        import.meta.dir,
        "../../../../ui/features/shell/ShellSidePaneContent.tsx",
      ),
      "utf8",
    );
    expect(canvasSource).not.toContain(
      "w-[var(--pamu-pane-locked-width,100%)]",
    );
    expect(sidePaneContentSource).toContain("showCloseButton={false}");
    expect(sidePaneContentSource).toContain("showWindowControls={false}");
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
