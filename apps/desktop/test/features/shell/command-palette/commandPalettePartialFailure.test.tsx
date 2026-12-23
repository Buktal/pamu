/**
 * Regression tests for Mod+K Command Palette partial failure resilience:
 * ensures `searchThreads` errors degrade strictly to an inline alert in the thread section
 * while keeping local commands and workspace file hits visible and Enter-executable.
 */

import { describe, expect, test } from "bun:test";
import type { WorkspaceFileEntry } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { ThreadSearchResultsBody } from "@/features/shell/command-palette/CommandPaletteDialog";
import type {
  CommandPaletteEntry,
  GroupedCommandPaletteEntries,
  UnifiedPaletteRow,
} from "@/features/shell/command-palette/commandPaletteModel";
import {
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
  test("renders local commands, workspace file hits, and inline thread error together when searchThreads fails", () => {
    const commandEntry = {
      kind: "action" as const,
      id: "cmd-new-thread",
      label: "New Thread",
      keywords: ["thread", "create"],
      execute: () => {},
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

    const html = renderToStaticMarkup(
      <ThreadSearchResultsBody
        listboxId="palette-test"
        searchError="SQLite FTS index locked"
        loading={false}
        unifiedRowCount={2}
        hasQuery={true}
        trimmedQuery="index"
        shouldSearchThreads={true}
        effectiveScope="current"
        groupedCommands={groupedCommands}
        groupedHits={{ titleHits: [], messageHits: [], flatHits: [] }}
        fileHits={[fileEntry]}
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
    expect(html).toContain("SQLite FTS index locked");
  });

  test("renders standalone error alert only when zero local commands, threads, and files match", () => {
    const html = renderToStaticMarkup(
      <ThreadSearchResultsBody
        listboxId="palette-empty-err"
        searchError="Thread search failed"
        loading={false}
        unifiedRowCount={0}
        hasQuery={true}
        trimmedQuery="zzzz"
        shouldSearchThreads={true}
        effectiveScope="all"
        groupedCommands={{ actions: [], workspaces: [], settings: [] }}
        groupedHits={{ titleHits: [], messageHits: [], flatHits: [] }}
        fileHits={[]}
        activeSelectedIndex={-1}
        onSwitchToAllWorkspaces={() => {}}
        onHover={() => {}}
        onSelectHit={() => {}}
        onSelectFile={() => {}}
      />,
    );

    expect(html).toContain('data-testid="thread-search-inline-error"');
    expect(html).toContain("Thread search failed");
    expect(html).not.toContain('data-testid="thread-search-empty"');
  });

  test("Enter key executes selected local command and opens selected file without being blocked by thread search failure", () => {
    let executedCommand = false;
    const openedFiles: WorkspaceFileEntry[] = [];
    const commandEntry: CommandPaletteEntry = {
      kind: "action",
      id: "cmd-open-settings",
      label: "Open Settings",
      keywords: ["settings"],
      execute: () => {
        executedCommand = true;
      },
    };
    const fileEntry: WorkspaceFileEntry = {
      relativePath: "README.md",
      label: "README.md",
      kind: "file",
    };
    const rows: UnifiedPaletteRow[] = [
      { kind: "command", entry: commandEntry },
      { kind: "file", entry: fileEntry },
    ];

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
});
