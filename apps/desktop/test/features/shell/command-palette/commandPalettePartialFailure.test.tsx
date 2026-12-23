/**
 * Regression tests for Mod+K Command Palette partial failure resilience:
 * ensures real `searchThreads` rejections degrade strictly to an inline alert in the thread section
 * while keeping local commands and workspace file hits visible and Enter-executable.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { WorkspaceFileEntry } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { ThreadSearchResultsBody } from "@/features/shell/command-palette/CommandPaletteDialog";
import {
  buildUnifiedPaletteRows,
  type CommandPaletteEntry,
  type GroupedCommandPaletteEntries,
} from "@/features/shell/command-palette/commandPaletteModel";
import {
  executeCommandPaletteSearch,
  handlePaletteKeyDown,
  type PaletteKeyboardEvent,
} from "@/features/shell/command-palette/useThreadSearchDialogState";

function makeKeyEvent(
  key: string,
): PaletteKeyboardEvent & { prevented: boolean } {
  const evt: PaletteKeyboardEvent & { prevented: boolean } = {
    key,
    prevented: false,
    preventDefault() {
      evt.prevented = true;
    },
    stopPropagation() {},
    nativeEvent: { isComposing: false, keyCode: 0, key },
  };
  return evt;
}

describe("Mod+K command palette partial failure resilience", () => {
  afterEach(() => {
    resetTestTransports();
  });

  test("real searchThreads rejection keeps local commands and workspace file hits rendered and Enter-executable", async () => {
    let executedCommand = false;
    const openedFiles: WorkspaceFileEntry[] = [];
    const commandEntry: CommandPaletteEntry = {
      kind: "action",
      id: "cmd-new-thread",
      label: "New Thread",
      keywords: ["thread", "create"],
      execute: () => {
        executedCommand = true;
      },
    };
    const groupedCommands: GroupedCommandPaletteEntries = {
      actions: [commandEntry],
      workspaces: [],
      settings: [],
    };
    const fileEntry: WorkspaceFileEntry = {
      relativePath: "src/index.ts",
      label: "index.ts",
      kind: "file",
    };

    installTestTransports({
      agent: {
        searchThreads: async () => {
          throw createCommandFailure(
            "database_error",
            "SQLite FTS index locked",
            "err-fts-1",
          );
        },
        searchWorkspaceFiles: async () => ({
          query: "index",
          entries: [fileEntry],
          truncated: false,
          rescanned: false,
        }),
      },
    });

    const result = await executeCommandPaletteSearch({
      query: "index",
      workspaceId: "ws-1",
      includeArchived: false,
      fileWorkspaceId: "ws-1",
      worktreePath: null,
      errorFallback: "Thread search failed",
    });

    expect(result.response).toBeNull();
    expect(result.searchError).toContain("err-fts-1");
    expect(result.fileHits).toEqual([fileEntry]);

    const rows = buildUnifiedPaletteRows(groupedCommands, [], result.fileHits);
    const html = renderToStaticMarkup(
      <ThreadSearchResultsBody
        listboxId="palette-test"
        searchError={result.searchError}
        loading={false}
        unifiedRowCount={rows.length}
        hasQuery={true}
        trimmedQuery="index"
        shouldSearchThreads={true}
        effectiveScope="current"
        groupedCommands={groupedCommands}
        groupedHits={{ titleHits: [], messageHits: [], flatHits: [] }}
        fileHits={result.fileHits}
        activeSelectedIndex={0}
        onSwitchToAllWorkspaces={() => {}}
        onHover={() => {}}
        onSelectHit={() => {}}
        onSelectFile={() => {}}
      />,
    );

    expect(html).toContain('data-testid="command-palette-group-actions"');
    expect(html).toContain("New Thread");
    expect(html).toContain('data-testid="command-palette-group-files"');
    expect(html).toContain("src/index.ts");
    expect(html).toContain('data-testid="thread-search-inline-error"');
    expect(html).toContain("err-fts-1");

    const cmdEvent = makeKeyEvent("Enter");
    handlePaletteKeyDown(cmdEvent, {
      unifiedRows: rows,
      activeSelectedIndex: 0,
      setSelectedIndex: () => {},
      setSearchDialogOpen: () => {},
      onSelectFile: (entry) => {
        openedFiles.push(entry);
      },
      onSelectHit: () => {},
    });
    expect(cmdEvent.prevented).toBe(true);
    expect(executedCommand).toBe(true);

    const fileEvent = makeKeyEvent("Enter");
    handlePaletteKeyDown(fileEvent, {
      unifiedRows: rows,
      activeSelectedIndex: 1,
      setSelectedIndex: () => {},
      setSearchDialogOpen: () => {},
      onSelectFile: (entry) => {
        openedFiles.push(entry);
      },
      onSelectHit: () => {},
    });
    expect(fileEvent.prevented).toBe(true);
    expect(openedFiles).toEqual([fileEntry]);
  });

  test("renders standalone error alert only when zero local commands, threads, and files match", async () => {
    installTestTransports({
      agent: {
        searchThreads: async () => {
          throw createCommandFailure(
            "database_error",
            "Thread search failed",
            "err-fts-2",
          );
        },
        searchWorkspaceFiles: async () => ({
          query: "zzzz",
          entries: [],
          truncated: false,
          rescanned: false,
        }),
      },
    });

    const result = await executeCommandPaletteSearch({
      query: "zzzz",
      workspaceId: null,
      includeArchived: false,
      fileWorkspaceId: "ws-1",
      worktreePath: null,
      errorFallback: "Thread search failed",
    });

    const html = renderToStaticMarkup(
      <ThreadSearchResultsBody
        listboxId="palette-empty-err"
        searchError={result.searchError}
        loading={false}
        unifiedRowCount={0}
        hasQuery={true}
        trimmedQuery="zzzz"
        shouldSearchThreads={true}
        effectiveScope="all"
        groupedCommands={{ actions: [], workspaces: [], settings: [] }}
        groupedHits={{ titleHits: [], messageHits: [], flatHits: [] }}
        fileHits={result.fileHits}
        activeSelectedIndex={-1}
        onSwitchToAllWorkspaces={() => {}}
        onHover={() => {}}
        onSelectHit={() => {}}
        onSelectFile={() => {}}
      />,
    );

    expect(html).toContain('data-testid="thread-search-inline-error"');
    expect(html).toContain("err-fts-2");
    expect(html).not.toContain('data-testid="thread-search-empty"');
  });
});
