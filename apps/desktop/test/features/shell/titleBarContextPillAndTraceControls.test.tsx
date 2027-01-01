/**
 * Regression tests for the unified TitleBar context pill, narrow-width overflow fallbacks,
 * sidebar-footer Help menu relocation, mode-aware Trace controls in TitleBar, and
 * TraceWaterfallBar collapse policy below 720px.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/Overlays";
import { ShellSidebarFooter } from "@/components/shell-chrome";
import { UpdateStatusButtonView } from "@/features/settings/updater/UpdateStatusButton";
import {
  createInitialUpdateState,
  useUpdaterStore,
} from "@/features/settings/updater/updaterStore";
import {
  TitleBar,
  type TitleBarThreadChrome,
} from "@/features/shell/titlebar/TitleBar";
import { TitleBarHelpMenu } from "@/features/shell/titlebar/TitleBarHelpMenu";
import {
  resolveTraceWaterfallExpanded,
  TRACE_WATERFALL_COLLAPSE_BREAKPOINT_PX,
} from "@/features/threads/trace/useThreadTraceState";
import { GitBranchSwitcher } from "@/features/workspace/git/GitBranchSwitcher";
import { workspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import { isGitWorkflowAvailable } from "@/features/workspace/git-workflow/gitWorkflowModel";
import i18n from "@/i18n";
import { useTraceToolbarStore } from "@/state";

function resetTestStores(): void {
  useTraceToolbarStore.getState().reset();
  useUpdaterStore.setState({
    state: createInitialUpdateState(),
    dialogOpen: false,
  });
  workspaceGitStore.getState().reset();
}

function makeBaseThreadChrome(
  overrides: Partial<TitleBarThreadChrome> = {},
): TitleBarThreadChrome {
  return {
    title: "Refactor TitleBar & Trace Header",
    workspaceId: "ws-1",
    workspaceName: "pamu",
    workspacePath: "/Users/dev/pamu",
    worktreePath: null,
    executionRootAvailable: true,
    isGitRepo: true,
    gitBranch: "feat/trace-header",
    gitBranchSlot: <GitBranchSwitcher variant="titlebar" embedded />,
    isRecovering: false,
    stageMode: "chat",
    onStageModeChange: () => {},
    searchOpen: false,
    onToggleSearch: () => {},
    traceControls: null,
    ...overrides,
  };
}

describe("TitleBarContextPill, Help relocation, and mode-aware Trace controls", () => {
  beforeEach(async () => {
    resetTestStores();
    await i18n.changeLanguage("en-US");
  });

  afterEach(() => {
    resetTestStores();
  });

  test("unifies workspace badge and branch inside one adaptive context pill with container-query truncation", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <TitleBar
            threadChrome={makeBaseThreadChrome()}
            showTerminalToggle
            onToggleTerminal={() => {}}
            hideWindowControls
          />
        </TooltipProvider>
      </I18nextProvider>,
    );

    expect(html).toContain('data-testid="titlebar-context-pill"');
    expect(html).toContain('data-testid="titlebar-workspace-badge"');
    expect(html).toContain("pamu");
    expect(html).toContain("feat/trace-header");
    expect(html).toContain("@max-[620px]/titlebar:max-w-16");
    expect(html).toContain("@max-[480px]/titlebar:hidden");
    expect(html).not.toContain('data-testid="titlebar-help-menu-trigger"');
    expect(html).not.toContain('data-testid="titlebar-trace-controls"');

    // Verifies Git workflow availability gate used by TitleBarContextPill and GitBranchSwitcher.
    expect(
      isGitWorkflowAvailable({
        workspaceId: "ws-1",
        worktreePath: null,
        executionRootKey: "ws-1::main",
        summary: {
          available: true,
          reason: null,
          repoRoot: "/Users/dev/pamu",
          workspacePrefix: null,
          currentBranch: "feat/trace-header",
          detachedHead: false,
          headOid: "abc1234567890",
          upstreamBranch: null,
          aheadCount: 0,
          behindCount: 0,
          defaultBranch: "main",
          remotes: [],
          dirty: false,
          unstagedCount: 0,
          stagedCount: 0,
          conflictedCount: 0,
          totalAdditions: 0,
          totalDeletions: 0,
          userName: "Pamu",
          userEmail: "pamu@local",
          operationInProgress: null,
          preparedCommitMessage: null,
          headCommitMessage: null,
        },
        staged: [],
        unstaged: [],
      }),
    ).toBe(true);
  });

  test("keeps UpdateStatusButton visible for active updates while omitting Help menu in active thread TitleBar", () => {
    const updateHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <UpdateStatusButtonView
            state={{
              ...createInitialUpdateState(),
              status: "available",
              currentVersion: "0.9.0",
              availableVersion: "0.10.0",
              releaseNotes: "Fixes",
              releaseDate: "2026-12-31",
              checkedAt: "2026-12-31T00:00:00Z",
            }}
            onOpenDialog={() => {}}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(updateHtml).toContain('data-testid="titlebar-update-pill"');

    const threadTitleBarHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <TitleBar threadChrome={makeBaseThreadChrome()} hideWindowControls />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(threadTitleBarHtml).not.toContain(
      'data-testid="titlebar-help-menu-trigger"',
    );
  });

  test("renders Help menu inside ShellSidebarFooter leadingSlot", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <ShellSidebarFooter
            theme="system"
            onSelectTheme={() => {}}
            settingsActive={false}
            onOpenSettings={() => {}}
            leadingSlot={
              <TitleBarHelpMenu
                side="top"
                triggerSize="icon-lg"
                testId="sidebar-help-menu-trigger"
              />
            }
          />
        </TooltipProvider>
      </I18nextProvider>,
    );

    expect(html).toContain('data-testid="shell-sidebar-footer"');
    expect(html).toContain('data-testid="sidebar-help-menu-trigger"');
    expect(html).toContain('data-testid="sidebar-theme-toggle"');
    expect(html).toContain('data-testid="sidebar-settings-button"');
  });

  test("replaces chat search button with TitleBarTraceControls when stageMode is trace", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <TitleBar
            threadChrome={makeBaseThreadChrome({
              stageMode: "trace",
              traceControls: {
                searchQuery: "bash",
                onSearchQueryChange: () => {},
                searchInputRef: { current: null },
                onlyAnomalies: true,
                anomalyCount: 2,
                onToggleAnomalies: () => {},
                loading: false,
                refreshing: false,
                onRefresh: () => {},
              },
            })}
            hideWindowControls
          />
        </TooltipProvider>
      </I18nextProvider>,
    );

    expect(html).toContain('data-testid="titlebar-trace-controls"');
    expect(html).toContain('data-testid="trace-search-input"');
    expect(html).toContain('data-testid="trace-anomalies-toggle"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-testid="trace-refresh"');
    expect(html).toContain('data-testid="titlebar-context-pill"');
    expect(html).not.toContain('aria-label="Search in conversation"');
  });

  test("useTraceToolbarStore preserves IME composition safety and resets on thread change", () => {
    const store = useTraceToolbarStore.getState();
    store.syncThread("thread-a");

    store.setSearchComposition(true, "");
    store.setSearchInput("ni");
    expect(useTraceToolbarStore.getState().searchInput).toBe("ni");
    expect(useTraceToolbarStore.getState().searchQuery).toBe("");

    store.setSearchComposition(false, "你好");
    expect(useTraceToolbarStore.getState().searchInput).toBe("你好");
    expect(useTraceToolbarStore.getState().searchQuery).toBe("你好");

    store.toggleOnlyAnomalies();
    store.requestRefresh();
    expect(useTraceToolbarStore.getState().onlyAnomalies).toBe(true);
    expect(useTraceToolbarStore.getState().refreshNonce).toBe(1);

    store.syncThread("thread-b");
    expect(useTraceToolbarStore.getState().searchInput).toBe("");
    expect(useTraceToolbarStore.getState().searchQuery).toBe("");
    expect(useTraceToolbarStore.getState().onlyAnomalies).toBe(false);
    expect(useTraceToolbarStore.getState().refreshNonce).toBe(0);
  });

  test("resolveTraceWaterfallExpanded defaults to collapsed below 720px and honors manual overrides", () => {
    expect(TRACE_WATERFALL_COLLAPSE_BREAKPOINT_PX).toBe(720);
    expect(resolveTraceWaterfallExpanded(null, true)).toBe(false);
    expect(resolveTraceWaterfallExpanded(null, false)).toBe(true);
    expect(resolveTraceWaterfallExpanded(true, true)).toBe(true);
    expect(resolveTraceWaterfallExpanded(false, false)).toBe(false);
  });
});
