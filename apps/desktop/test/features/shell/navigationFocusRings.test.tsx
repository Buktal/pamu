/**
 * Accessibility focus-ring and keyboard navigation regressions for desktop navigation surfaces:
 * - Tab overview search wrapper (`SidePaneTabOverview`)
 * - Command palette combobox header wrapper (`CommandPaletteDialog`)
 * - Workspace file tree rows and folder chevrons (`WorkspaceFileTree`)
 * - Shared base `Input` focus ring preservation (`components/ui/input`)
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { WorkspaceDirectoryListing } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { Input } from "@/components/ui/input";
import {
  handlePaletteKeyDown,
  type PaletteKeyboardEvent,
} from "@/features/shell/command-palette/useThreadSearchDialogState";
import {
  applyDirectoryListing,
  buildTreeNodes,
  createEmptyFileTreeState,
  flattenVisibleTreeRows,
  resolveTreeKeyAction,
} from "@/features/workspace/file-tree/fileTreeModel";
import { WorkspaceFileTree } from "@/features/workspace/file-tree/WorkspaceFileTree";
import i18n from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";

const UI_ROOT = resolve(import.meta.dir, "..", "..", "..", "ui");

function makePaletteKeyEvent(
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

describe("Navigation surface focus rings (WCAG 2.2 SC 2.4.7)", () => {
  test("base Input uses unified focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50", () => {
    const html = renderToStaticMarkup(
      createElement(Input, { "aria-label": "Standard input" }),
    );
    expect(html).toContain("focus-visible:border-ring");
    expect(html).toContain("focus-visible:ring-3");
    expect(html).toContain("focus-visible:ring-ring/50");
  });

  test("SidePaneTabOverview search wrapper applies inset focus-within ring without clipping", () => {
    const source = readFileSync(
      resolve(UI_ROOT, "features/workspace/pane/SidePaneTabOverview.tsx"),
      "utf8",
    );
    const searchInputIndex = source.indexOf(
      'data-testid="side-pane-tab-overview-search"',
    );
    expect(searchInputIndex).toBeGreaterThan(-1);
    const wrapperSlice = source.slice(
      Math.max(0, searchInputIndex - 450),
      searchInputIndex,
    );
    expect(wrapperSlice).toContain("focus-within:ring-2");
    expect(wrapperSlice).toContain("focus-within:ring-ring/50");
    expect(wrapperSlice).toContain("focus-within:ring-inset");
    expect(wrapperSlice).toContain("forced-colors:focus-within:outline-2");
  });

  test("CommandPaletteDialog combobox header wrapper applies inset focus-within ring while preserving aria-activedescendant", () => {
    const source = readFileSync(
      resolve(
        UI_ROOT,
        "features/shell/command-palette/CommandPaletteDialog.tsx",
      ),
      "utf8",
    );
    const comboboxIndex = source.indexOf('role="combobox"');
    expect(comboboxIndex).toBeGreaterThan(-1);
    const headerSlice = source.slice(
      Math.max(0, comboboxIndex - 450),
      comboboxIndex + 260,
    );
    expect(headerSlice).toContain("focus-within:ring-2");
    expect(headerSlice).toContain("focus-within:ring-ring/50");
    expect(headerSlice).toContain("focus-within:ring-inset");
    expect(headerSlice).toContain("forced-colors:focus-within:outline-2");
    expect(headerSlice).toContain("aria-activedescendant={activeOptionId}");

    let selectedIndex = 0;
    let dialogOpen = true;
    const unifiedRows = [
      {
        kind: "command" as const,
        entry: {
          kind: "action" as const,
          id: "a",
          label: "Action A",
          keywords: [],
          execute: () => {},
        },
      },
      {
        kind: "command" as const,
        entry: {
          kind: "action" as const,
          id: "b",
          label: "Action B",
          keywords: [],
          execute: () => {},
        },
      },
    ];

    const downEvt = makePaletteKeyEvent("ArrowDown");
    handlePaletteKeyDown(downEvt, {
      unifiedRows,
      activeSelectedIndex: selectedIndex,
      setSelectedIndex: (updater) => {
        selectedIndex =
          typeof updater === "function" ? updater(selectedIndex) : updater;
      },
      setSearchDialogOpen: (open) => {
        dialogOpen = open;
      },
      onSelectHit: () => {},
      onSelectFile: () => {},
    });
    expect(downEvt.prevented).toBe(true);
    expect(selectedIndex).toBe(1);
    expect(dialogOpen).toBe(true);

    const upEvt = makePaletteKeyEvent("ArrowUp");
    handlePaletteKeyDown(upEvt, {
      unifiedRows,
      activeSelectedIndex: selectedIndex,
      setSelectedIndex: (updater) => {
        selectedIndex =
          typeof updater === "function" ? updater(selectedIndex) : updater;
      },
      setSearchDialogOpen: (open) => {
        dialogOpen = open;
      },
      onSelectHit: () => {},
      onSelectFile: () => {},
    });
    expect(upEvt.prevented).toBe(true);
    expect(selectedIndex).toBe(0);
    expect(dialogOpen).toBe(true);
  });

  test("WorkspaceFileTree exposes group/tree focus ring on selected treeitem and focus-visible ring on folder chevron", () => {
    const listing: WorkspaceDirectoryListing = {
      relativeDir: "",
      truncated: false,
      maxEntries: 2000,
      entries: [
        {
          relativePath: "src",
          name: "src",
          kind: "directory",
          sizeBytes: null,
          hidden: false,
          ignored: false,
          isSymlink: false,
        },
        {
          relativePath: "README.md",
          name: "README.md",
          kind: "file",
          sizeBytes: 128,
          hidden: false,
          ignored: false,
          isSymlink: false,
        },
      ],
    };
    const treeState = applyDirectoryListing(
      createEmptyFileTreeState({
        workspaceId: "ws-focus",
        worktreePath: null,
        rootKey: buildExecutionRootKey("ws-focus", null),
      }),
      listing,
    );
    const expandedDirs = new Set<string>();
    const nodes = buildTreeNodes(treeState);
    const rows = flattenVisibleTreeRows(nodes);

    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(WorkspaceFileTree, {
          workspaceName: "Demo",
          nodes,
          expandedDirs,
          selectedPath: "src",
          highlightedPath: null,
          revealTarget: null,
          rootLoading: false,
          rootError: null,
          rootTruncated: false,
          onToggleDirectory: () => {},
          onSelectFile: () => {},
          onSelectPath: () => {},
          onCopyRelativePath: () => {},
          onCopyAbsolutePath: () => {},
          onRevealInFileManager: () => {},
          onOpenExternal: () => {},
          onInsertMention: () => {},
          onRetryRoot: () => {},
        }),
      ),
    );

    expect(html).toContain('role="tree"');
    expect(html).toContain("group/tree");

    const source = readFileSync(
      resolve(UI_ROOT, "features/workspace/file-tree/WorkspaceFileTree.tsx"),
      "utf8",
    );
    expect(source).toContain("group-focus-visible/tree:ring-2");
    expect(source).toContain("group-focus-visible/tree:ring-ring/50");
    expect(source).toContain("group-focus-visible/tree:ring-inset");
    expect(source).toContain(
      "forced-colors:group-focus-visible/tree:outline-2",
    );

    const chevronIndex = source.indexOf('data-tree-chevron="true"');
    expect(chevronIndex).toBeGreaterThan(-1);
    const chevronSlice = source.slice(chevronIndex, chevronIndex + 700);
    expect(chevronSlice).toContain("focus-visible:ring-2");
    expect(chevronSlice).toContain("focus-visible:ring-ring/50");
    expect(chevronSlice).toContain("forced-colors:focus-visible:outline-2");

    expect(
      resolveTreeKeyAction({
        key: "ArrowDown",
        rows,
        activeIndex: 0,
        expandedDirs,
      }),
    ).toEqual({ type: "focus", index: 1, path: "README.md" });
    expect(
      resolveTreeKeyAction({
        key: "ArrowUp",
        rows,
        activeIndex: 1,
        expandedDirs,
      }),
    ).toEqual({ type: "focus", index: 0, path: "src" });
  });
});
