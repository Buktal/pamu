/**
 * Unit tests for the unified Mod+K Command Palette model, multi-token filtering,
 * command-only prefix (`>`), unified row ordering, and row rendering.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  ThreadSearchHit,
  Workspace,
  WorkspaceFileEntry,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { useUpdaterStore } from "@/features/settings/updater/updaterStore";
import {
  CommandPaletteEntryRow,
  CommandPaletteResultsList,
} from "@/features/shell/command-palette/CommandPaletteRows";
import {
  buildCommandPaletteEntries,
  buildUnifiedPaletteRows,
  type CommandPaletteActionLabels,
  DEFAULT_QUICK_ACTION_LIMIT,
  filterCommandPaletteEntries,
  groupCommandPaletteEntries,
  parsePaletteQuery,
} from "@/features/shell/command-palette/commandPaletteModel";
import { useThreadSearchPaletteEntries } from "@/features/shell/command-palette/useThreadSearchPaletteEntries";
import i18n from "@/i18n";
import { useDialogStore, useNavigationStore } from "@/state";

const SAMPLE_LABELS: CommandPaletteActionLabels = {
  newThread: "New thread",
  openSchedules: "Scheduled tasks",
  toggleSidebar: "Toggle sidebar",
  toggleSidePane: "Toggle right side pane",
  openFilesPane: "Open Files pane",
  openChangesPane: "Open Changes pane",
  toggleTerminal: "Toggle integrated terminal",
  openInExternalEditor: "Open active workspace in external editor",
  cycleTheme: "Cycle appearance theme",
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  zoomReset: "Reset zoom",
  openSettings: "Open settings",
  exportDiagnostics: "Export diagnostic bundle",
  checkUpdates: "Check for updates",
  openAbout: "About Pamu",
  settingsSectionLabels: {
    general: "General",
    providers: "Providers",
    appearance: "Appearance",
    shortcuts: "Shortcuts",
    extensions: "Extensions",
    permissions: "Permissions",
    usage: "Usage",
    archive: "Archive",
    "data-storage": "Data & Storage",
  },
};

const SAMPLE_WORKSPACES: Workspace[] = [
  {
    id: "ws-alpha",
    name: "Alpha Repo",
    path: "/projects/alpha",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 2,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  },
  {
    id: "ws-beta",
    name: "Beta Service",
    path: "/projects/beta",
    available: true,
    isGitRepo: true,
    gitBranch: "develop",
    lastOpenedAt: 4,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  },
];

// Module-level SSR probe component executing a render callback under React's hook dispatcher.
function RenderProbe({ run }: { run: () => void }) {
  run();
  return null;
}

afterEach(() => {
  useDialogStore.setState({ diagnosticBundleOpen: false, aboutOpen: false });
});

describe("unified Mod+K Command Palette", () => {
  test("parses leading '>' into command-only mode and trims query text", () => {
    expect(parsePaletteQuery("  > zoom in  ")).toEqual({
      commandOnly: true,
      text: "zoom in",
    });
    expect(parsePaletteQuery(">")).toEqual({
      commandOnly: true,
      text: "",
    });
    expect(parsePaletteQuery("  alpha ")).toEqual({
      commandOnly: false,
      text: "alpha",
    });
  });

  test("returns bounded quick actions when empty and full catalog on '>'", () => {
    const invoked: string[] = [];
    const entries = buildCommandPaletteEntries({
      labels: SAMPLE_LABELS,
      workspaces: SAMPLE_WORKSPACES,
      activeWorkspaceId: "ws-alpha",
      shortcuts: { newThread: "Ctrl+N" },
      handlers: {
        onNewThread: () => invoked.push("new-thread"),
        onOpenSchedules: () => invoked.push("schedules"),
        onToggleSidebar: () => invoked.push("sidebar"),
        onToggleSidePane: () => invoked.push("side-pane"),
        onOpenFilesPane: () => invoked.push("files"),
        onOpenChangesPane: () => invoked.push("changes"),
        onToggleTerminal: () => invoked.push("terminal"),
        onOpenInExternalEditor: () => invoked.push("editor"),
        onCycleTheme: () => invoked.push("theme"),
        onZoomIn: () => invoked.push("zoom-in"),
        onZoomOut: () => invoked.push("zoom-out"),
        onZoomReset: () => invoked.push("zoom-reset"),
        onOpenSettingsSection: (s) => invoked.push(`settings:${s}`),
        onSelectWorkspace: (id) => invoked.push(`workspace:${id}`),
        onExportDiagnostics: () => invoked.push("export-diagnostics"),
        onCheckUpdates: () => invoked.push("check-updates"),
        onOpenAbout: () => invoked.push("about"),
      },
    });

    const emptyDefaults = filterCommandPaletteEntries(entries, "");
    expect(emptyDefaults.length).toBe(DEFAULT_QUICK_ACTION_LIMIT);
    expect(emptyDefaults.every((e) => e.kind === "action")).toBe(true);

    const allCommands = filterCommandPaletteEntries(entries, ">");
    expect(allCommands.length).toBe(entries.length);

    const diagnosticMatch = filterCommandPaletteEntries(entries, "diagnostics");
    expect(diagnosticMatch.map((e) => e.id)).toContain(
      "action:export-diagnostics",
    );
    diagnosticMatch
      .find((e) => e.id === "action:export-diagnostics")
      ?.execute();
    expect(invoked).toContain("export-diagnostics");

    const zhDiagnosticMatch = filterCommandPaletteEntries(entries, "诊断包");
    expect(zhDiagnosticMatch.map((e) => e.id)).toContain(
      "action:export-diagnostics",
    );

    const workspaceMatch = filterCommandPaletteEntries(entries, "beta");
    expect(workspaceMatch.map((e) => e.id)).toContain("workspace:ws-beta");
    workspaceMatch.find((e) => e.id === "workspace:ws-beta")?.execute();
    expect(invoked).toContain("workspace:ws-beta");

    const settingsMatch = filterCommandPaletteEntries(entries, "代理");
    expect(settingsMatch.map((e) => e.id)).toContain("settings:general");
    settingsMatch.find((e) => e.id === "settings:general")?.execute();
    expect(invoked).toContain("settings:general");

    const aboutMatches = filterCommandPaletteEntries(entries, "about");
    expect(aboutMatches.map((e) => e.id)).toContain("action:open-about");
    expect(aboutMatches.some((e) => e.id === "settings:about")).toBe(false);

    const updateMatches = filterCommandPaletteEntries(entries, "update");
    expect(updateMatches.map((e) => e.id)).toContain("action:check-updates");
    expect(updateMatches.map((e) => e.id)).toContain("settings:general");
    updateMatches.find((e) => e.id === "action:check-updates")?.execute();
    expect(invoked).toContain("check-updates");
  });

  test("merges grouped commands ahead of thread hits in deterministic linear order", () => {
    const noop = () => {};
    const entries = buildCommandPaletteEntries({
      labels: SAMPLE_LABELS,
      workspaces: SAMPLE_WORKSPACES,
      activeWorkspaceId: "ws-alpha",
      handlers: {
        onNewThread: noop,
        onOpenSchedules: noop,
        onToggleSidebar: noop,
        onToggleSidePane: noop,
        onOpenFilesPane: noop,
        onOpenChangesPane: noop,
        onToggleTerminal: noop,
        onCycleTheme: noop,
        onZoomIn: noop,
        onZoomOut: noop,
        onZoomReset: noop,
        onOpenSettingsSection: noop,
        onSelectWorkspace: noop,
        onExportDiagnostics: noop,
        onCheckUpdates: noop,
        onOpenAbout: noop,
      },
    });
    const grouped = groupCommandPaletteEntries(
      filterCommandPaletteEntries(entries, "alpha"),
    );
    const hits: ThreadSearchHit[] = [
      {
        threadId: "t-1",
        workspaceId: "ws-alpha",
        workspaceName: "Alpha Repo",
        workspacePath: "/projects/alpha",
        threadTitle: "Alpha bugfix",
        turnId: null,
        kind: "title",
        snippet: "Alpha bugfix",
        matchedAt: 100,
        threadUpdatedAt: 100,
      },
    ];
    const rows = buildUnifiedPaletteRows(grouped, hits);
    expect(rows.length).toBe(2);
    expect(rows[0].kind).toBe("command");
    expect(rows[1].kind).toBe("hit");
  });

  test("renders CommandPaletteEntryRow for actions with shortcuts and active workspaces", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <CommandPaletteEntryRow
          entry={{
            kind: "action",
            id: "action:new-thread",
            label: "New thread",
            keywords: ["new"],
            shortcutHint: "Ctrl+N",
            execute: () => {},
          }}
          listboxId="palette"
          linearIndex={0}
          isSelected={true}
          query="new"
          onHover={() => {}}
        />
        <CommandPaletteEntryRow
          entry={{
            kind: "workspace",
            id: "workspace:ws-alpha",
            workspaceId: "ws-alpha",
            name: "Alpha Repo",
            path: "/projects/alpha",
            isGitRepo: true,
            isActive: true,
            execute: () => {},
          }}
          listboxId="palette"
          linearIndex={1}
          isSelected={false}
          query=""
          onHover={() => {}}
        />
      </I18nextProvider>,
    );
    expect(html).toContain("Ctrl+N");
    expect(html).toContain("/projects/alpha");
    expect(html).toContain("command-palette-entry");
  });

  test("aggregates workspace file search hits into unified rows and renders the files group", () => {
    const fileHits: WorkspaceFileEntry[] = [
      {
        relativePath: "src/app/router.ts",
        label: "router.ts",
        kind: "file",
      },
    ];
    const rows = buildUnifiedPaletteRows(
      { actions: [], workspaces: [], settings: [] },
      [],
      fileHits,
    );
    expect(rows).toEqual([{ kind: "file", entry: fileHits[0] }]);

    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <CommandPaletteResultsList
          listboxId="palette"
          groupedCommands={{ actions: [], workspaces: [], settings: [] }}
          groupedHits={{ titleHits: [], messageHits: [], flatHits: [] }}
          fileHits={fileHits}
          shouldSearchThreads={true}
          trimmedQuery="router"
          activeSelectedIndex={0}
          onHover={() => {}}
          onSelectHit={() => {}}
          onSelectFile={() => {}}
        />
      </I18nextProvider>,
    );
    expect(html).toContain("command-palette-group-files");
    expect(html).toContain("command-palette-file-hit");
    expect(html).toContain("src/app/");
  });

  test("startNewThread switches to Home for a chosen workspace and clears activeThreadId", () => {
    const nav = useNavigationStore.getState();
    useNavigationStore.setState(useNavigationStore.getInitialState(), true);
    nav.selectThread("thread-old", "ws-alpha");
    nav.setActiveView("settings");

    useNavigationStore.getState().startNewThread("ws-beta");
    const updated = useNavigationStore.getState();
    expect(updated.activeView).toBe("home");
    expect(updated.activeWorkspaceId).toBe("ws-beta");
    expect(updated.activeThreadId).toBeNull();
    useNavigationStore.setState(useNavigationStore.getInitialState(), true);
  });

  test("useThreadSearchPaletteEntries wires action:export-diagnostics to close palette and open diagnostic bundle dialog", () => {
    let paletteClosed = false;
    let capturedEntries: ReturnType<typeof useThreadSearchPaletteEntries> = [];

    renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <RenderProbe
          run={() => {
            capturedEntries = useThreadSearchPaletteEntries({
              workspaces: SAMPLE_WORKSPACES,
              activeWorkspace: SAMPLE_WORKSPACES[0],
              activeWorkspaceId: SAMPLE_WORKSPACES[0].id,
              activeWorktreePath: null,
              setSearchDialogOpen: (open) => {
                if (!open) paletteClosed = true;
              },
              t: i18n.t.bind(i18n),
            });
          }}
        />
      </I18nextProvider>,
    );

    const exportEntry = capturedEntries.find(
      (entry) => entry.id === "action:export-diagnostics",
    );
    expect(exportEntry).toBeDefined();
    expect(useDialogStore.getState().diagnosticBundleOpen).toBe(false);

    exportEntry?.execute();
    expect(paletteClosed).toBe(true);
    expect(useDialogStore.getState().diagnosticBundleOpen).toBe(true);

    let checkCalls = 0;
    const origCheck = useUpdaterStore.getState().checkForUpdates;
    useUpdaterStore.setState({
      state: { ...useUpdaterStore.getState().state, status: "idle" },
      checkForUpdates: async () => {
        checkCalls += 1;
        return useUpdaterStore.getState().state;
      },
    });
    useNavigationStore.setState({ activeView: "home" });
    try {
      const checkEntry = capturedEntries.find(
        (entry) => entry.id === "action:check-updates",
      );
      expect(checkEntry).toBeDefined();
      checkEntry?.execute();
      expect(useDialogStore.getState().aboutOpen).toBe(true);
      expect(useNavigationStore.getState().activeView).toBe("home");
      expect(checkCalls).toBe(1);
    } finally {
      useUpdaterStore.setState({ checkForUpdates: origCheck });
    }
  });
});
