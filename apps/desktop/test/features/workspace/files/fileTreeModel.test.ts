/**
 * Unit tests for workspace file tree lazy state transitions, bounded watch directory selection,
 * watcher event deduplication, sequential search-reveal ancestor expansion, and Material icon matching.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import type { WorkspaceDirectoryListing } from "@pamu/contracts";
import {
  ensureMaterialIconsLoaded,
  resolveMaterialIconKey,
  resolveMaterialIconSvgFile,
} from "@/components/file-icon";
import {
  applyDirectoryError,
  applyDirectoryListing,
  buildTreeNodes,
  buildVirtualizedTreeRows,
  computeDirsToRefreshOnWatchEvent,
  computeRenameSelectionRange,
  computeTabsToRefreshOnWatchEvent,
  createEmptyFileTreeState,
  dispatchTreeRowClick,
  findTreeTypeaheadMatch,
  flattenVisibleTreeRows,
  getAncestorDirs,
  getParentRelativeDir,
  getWatchedExpandedDirs,
  getWatchedWorkspaceDirs,
  isTreeChevronEventTarget,
  joinWorkspaceAbsolutePath,
  MAX_WATCHED_EXPANDED_DIRS,
  markDirectoryLoading,
  resolveCreateTargetDir,
  resolveNextFocusPathAfterTrash,
  resolveTreeEntryColorClass,
  resolveTreeKeyAction,
  revealPathInTreeState,
  toggleExpandedDirectorySet,
  validateInlineEntryName,
} from "@/features/workspace/file-tree/fileTreeModel";

describe("fileTreeModel", () => {
  beforeAll(async () => {
    await ensureMaterialIconsLoaded();
  });

  test("computes ordered ancestor directories from workspace root to parent", () => {
    expect(getAncestorDirs("README.md")).toEqual([""]);
    expect(getAncestorDirs("src/main.rs")).toEqual(["", "src"]);
    expect(getAncestorDirs("apps/desktop/ui/App.tsx")).toEqual([
      "",
      "apps",
      "apps/desktop",
      "apps/desktop/ui",
    ]);
    expect(getAncestorDirs("./src\\nested\\file.ts")).toEqual([
      "",
      "src",
      "src/nested",
    ]);
  });

  test("bounds watched expanded directories to MAX_WATCHED_EXPANDED_DIRS with root always first", () => {
    const many = new Set<string>();
    for (let idx = 0; idx < MAX_WATCHED_EXPANDED_DIRS + 10; idx += 1) {
      many.add(`dir-${String(idx).padStart(3, "0")}`);
    }
    const watched = getWatchedExpandedDirs(many);
    expect(watched.length).toBe(MAX_WATCHED_EXPANDED_DIRS);
    expect(watched[0]).toBe("");
    expect(watched[1]).toBe("dir-000");
  });

  test("retains open tab parent directories in the bounded watch set when folders are collapsed", () => {
    expect(getParentRelativeDir("README.md")).toBe("");
    expect(getParentRelativeDir("src/app.ts")).toBe("src");
    expect(getParentRelativeDir("./deep\\nested\\file.ts")).toBe("deep/nested");

    const manyExpanded = new Set<string>();
    for (let idx = 0; idx < MAX_WATCHED_EXPANDED_DIRS + 5; idx += 1) {
      manyExpanded.add(`a-dir-${String(idx).padStart(3, "0")}`);
    }

    const watched = getWatchedWorkspaceDirs({
      expandedDirs: manyExpanded,
      openFilePaths: ["z-open/clean.ts", "README.md", "z-other/nested/view.ts"],
    });

    expect(watched.length).toBe(MAX_WATCHED_EXPANDED_DIRS);
    expect(watched[0]).toBe("");
    // Open tab parent directories take precedence over expanded folders.
    expect(watched).toContain("z-other/nested");
    expect(watched).toContain("z-open");
    // No duplicates when root file or already-expanded dir overlaps.
    expect(new Set(watched).size).toBe(watched.length);
  });

  test("matches open tabs affected by watcher events on direct parent or ancestor directories", () => {
    const openPaths = [
      "README.md",
      "src/app.ts",
      "deep/unexpanded/secret.ts",
      "other/file.ts",
    ];

    expect(
      computeTabsToRefreshOnWatchEvent(openPaths, ["deep/unexpanded"]),
    ).toEqual(["deep/unexpanded/secret.ts"]);

    // Renaming/removing an ancestor folder also triggers recheck for descendant open tabs.
    expect(computeTabsToRefreshOnWatchEvent(openPaths, ["deep"])).toEqual([
      "deep/unexpanded/secret.ts",
    ]);

    // Root directory changes only target root-level open tabs, not unrelated subdirectories.
    expect(computeTabsToRefreshOnWatchEvent(openPaths, [""])).toEqual([
      "README.md",
    ]);
  });

  test("deduplicates watcher refresh events and ignores collapsed or unloaded directories", () => {
    const loaded = new Set(["", "src", "src/components", "collapsed"]);
    const expanded = new Set(["src", "src/components"]);

    const toRefresh = computeDirsToRefreshOnWatchEvent(loaded, expanded, [
      "src",
      "src/",
      "",
      "collapsed",
      "unloaded",
      "./src/components",
      "src",
    ]);

    expect(toRefresh).toEqual(["src", "", "src/components"]);
  });

  test("prunes removed subdirectories when a parent directory refreshes", () => {
    let state = createEmptyFileTreeState({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: "ws-1::",
    });
    state = markDirectoryLoading(state, "");
    state = applyDirectoryListing(state, {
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
      ],
    });
    state = {
      ...state,
      expandedDirs: new Set(["src"]),
    };
    state = applyDirectoryListing(state, {
      relativeDir: "src",
      truncated: false,
      maxEntries: 2000,
      entries: [
        {
          relativePath: "src/app.ts",
          name: "app.ts",
          kind: "file",
          sizeBytes: 42,
          hidden: false,
          ignored: false,
          isSymlink: false,
        },
      ],
    });
    expect(buildTreeNodes(state)[0]?.children.length).toBe(1);

    // Refresh root after `src` was deleted externally.
    state = applyDirectoryListing(state, {
      relativeDir: "",
      truncated: false,
      maxEntries: 2000,
      entries: [],
    });
    expect(state.childrenByDir.src).toBeUndefined();
    expect(state.expandedDirs.has("src")).toBe(false);
    expect(state.loadedDirs.has("src")).toBe(false);
  });

  test("records and clears directory errors cleanly", () => {
    let state = createEmptyFileTreeState({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: "ws-1::",
    });
    state = markDirectoryLoading(state, "src");
    state = applyDirectoryError(state, "src", "permission denied");
    expect(state.loadingDirs.has("src")).toBe(false);
    expect(state.errorByDir.src).toBe("permission denied");

    state = markDirectoryLoading(state, "src");
    expect(state.errorByDir.src).toBeUndefined();
    expect(state.loadingDirs.has("src")).toBe(true);
  });

  test("sequentially loads unloaded ancestors and expands full path on search match reveal", async () => {
    const listings: Record<string, WorkspaceDirectoryListing> = {
      "": {
        relativeDir: "",
        truncated: false,
        maxEntries: 2000,
        entries: [
          {
            relativePath: "apps",
            name: "apps",
            kind: "directory",
            sizeBytes: null,
            hidden: false,
            ignored: false,
            isSymlink: false,
          },
        ],
      },
      apps: {
        relativeDir: "apps",
        truncated: false,
        maxEntries: 2000,
        entries: [
          {
            relativePath: "apps/desktop",
            name: "desktop",
            kind: "directory",
            sizeBytes: null,
            hidden: false,
            ignored: false,
            isSymlink: false,
          },
        ],
      },
      "apps/desktop": {
        relativeDir: "apps/desktop",
        truncated: false,
        maxEntries: 2000,
        entries: [
          {
            relativePath: "apps/desktop/App.tsx",
            name: "App.tsx",
            kind: "file",
            sizeBytes: 120,
            hidden: false,
            ignored: false,
            isSymlink: false,
          },
        ],
      },
    };

    const loadOrder: string[] = [];
    const initial = createEmptyFileTreeState({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: "ws-1::",
    });
    const revealed = await revealPathInTreeState({
      state: initial,
      targetRelativePath: "apps/desktop/App.tsx",
      loadDirectory: async (dir) => {
        loadOrder.push(dir);
        const found = listings[dir];
        if (!found) throw new Error(`missing fixture for ${dir}`);
        return found;
      },
    });

    expect(loadOrder).toEqual(["", "apps", "apps/desktop"]);
    expect(revealed.expandedDirs.has("apps")).toBe(true);
    expect(revealed.expandedDirs.has("apps/desktop")).toBe(true);
    expect(revealed.selectedPath).toBe("apps/desktop/App.tsx");
    expect(revealed.highlightedPath).toBe("apps/desktop/App.tsx");

    const tree = buildTreeNodes(revealed);
    expect(tree[0]?.children[0]?.children[0]?.id).toBe("apps/desktop/App.tsx");

    // Revealing a sibling file inside already-loaded ancestors must not reload them.
    loadOrder.length = 0;
    await revealPathInTreeState({
      state: revealed,
      targetRelativePath: "apps/desktop/App.tsx",
      loadDirectory: async (dir) => {
        loadOrder.push(dir);
        const found = listings[dir];
        if (!found) throw new Error(`missing fixture for ${dir}`);
        return found;
      },
    });
    expect(loadOrder).toEqual([]);
  });

  test("joins absolute workspace paths cleanly on Windows and POSIX roots", () => {
    expect(joinWorkspaceAbsolutePath("D:\\Project\\Pamu", "src/main.rs")).toBe(
      "D:\\Project\\Pamu\\src\\main.rs",
    );
    expect(
      joinWorkspaceAbsolutePath("/Users/dev/project/", "apps/ui/App.tsx"),
    ).toBe("/Users/dev/project/apps/ui/App.tsx");
  });

  test("maps Git file statuses and ignored entries to semantic token classes", () => {
    expect(
      resolveTreeEntryColorClass({
        gitStatus: "modified",
        ignored: false,
        hidden: false,
      }),
    ).toBe("text-git-modified");
    expect(
      resolveTreeEntryColorClass({
        gitStatus: "added",
        ignored: false,
        hidden: false,
      }),
    ).toBe("text-git-added");
    expect(
      resolveTreeEntryColorClass({
        gitStatus: "untracked",
        ignored: false,
        hidden: false,
      }),
    ).toBe("text-git-added");
    expect(
      resolveTreeEntryColorClass({
        gitStatus: "deleted",
        ignored: false,
        hidden: false,
      }),
    ).toBe("text-git-deleted");
    expect(resolveTreeEntryColorClass({ ignored: true, hidden: false })).toBe(
      "text-subtle-foreground",
    );
    expect(resolveTreeEntryColorClass({ ignored: false, hidden: false })).toBe(
      "text-foreground",
    );
  });

  test("resolves material-icon-theme icon keys and SVG files for files and folders", () => {
    const tsKey = resolveMaterialIconKey({
      name: "App.tsx",
      kind: "file",
      themeMode: "dark",
    });
    expect(resolveMaterialIconSvgFile(tsKey)).toEndWith(".svg");

    const rsKey = resolveMaterialIconKey({
      name: "main.rs",
      kind: "file",
      themeMode: "dark",
    });
    expect(rsKey).toBe("rust");
    expect(resolveMaterialIconSvgFile(rsKey)).toBe("rust.svg");

    const srcFolderClosed = resolveMaterialIconKey({
      name: "src",
      kind: "directory",
      expanded: false,
      themeMode: "dark",
    });
    const srcFolderOpen = resolveMaterialIconKey({
      name: "src",
      kind: "directory",
      expanded: true,
      themeMode: "dark",
    });
    expect(srcFolderClosed).not.toBe(srcFolderOpen);
    expect(resolveMaterialIconSvgFile(srcFolderOpen)).toEndWith(".svg");
  });

  test("ignores bubbled chevron clicks on directory rows so folders toggle exactly once", () => {
    const chevronTarget = {
      closest: (selector: string) =>
        selector === '[data-tree-chevron="true"]'
          ? { tagName: "BUTTON" }
          : null,
    };
    const labelTarget = {
      closest: () => null,
    };

    expect(isTreeChevronEventTarget(chevronTarget)).toBe(true);
    expect(isTreeChevronEventTarget(labelTarget)).toBe(false);
    expect(isTreeChevronEventTarget(null)).toBe(false);

    let expanded = new Set<string>();
    const selectedPaths: string[] = [];
    const openedFiles: string[] = [];
    let toggleCalls = 0;

    // Simulates React Aria's `slot="chevron"` press followed by the bubbled DOM `click` on the row.
    const simulateChevronClick = (dir: string) => {
      expanded = toggleExpandedDirectorySet(expanded, dir);
      toggleCalls += 1;
      dispatchTreeRowClick({
        target: chevronTarget,
        nodeId: dir,
        isDirectory: true,
        onSelectPath: (path) => selectedPaths.push(path),
        onToggleDirectory: (targetDir) => {
          expanded = toggleExpandedDirectorySet(expanded, targetDir);
          toggleCalls += 1;
        },
        onSelectFile: (path) => openedFiles.push(path),
      });
    };

    // Clicking chevron opens the folder once (does NOT immediately collapse it back).
    simulateChevronClick("src");
    expect(toggleCalls).toBe(1);
    expect(expanded.has("src")).toBe(true);

    // Clicking the directory row label outside chevron collapses the folder once.
    const rowHandled = dispatchTreeRowClick({
      target: labelTarget,
      nodeId: "src",
      isDirectory: true,
      onSelectPath: (path) => selectedPaths.push(path),
      onToggleDirectory: (targetDir) => {
        expanded = toggleExpandedDirectorySet(expanded, targetDir);
        toggleCalls += 1;
      },
      onSelectFile: (path) => openedFiles.push(path),
    });
    expect(rowHandled).toBe(true);
    expect(toggleCalls).toBe(2);
    expect(expanded.has("src")).toBe(false);
    expect(selectedPaths).toEqual(["src"]);

    // Clicking a file row selects and opens the file without toggling directories.
    dispatchTreeRowClick({
      target: labelTarget,
      nodeId: "src/main.rs",
      isDirectory: false,
      onSelectPath: (path) => selectedPaths.push(path),
      onToggleDirectory: () => {
        toggleCalls += 1;
      },
      onSelectFile: (path) => openedFiles.push(path),
    });
    expect(toggleCalls).toBe(2);
    expect(openedFiles).toEqual(["src/main.rs"]);
  });

  test("flattens visible rows with ARIA levels and handles WAI-ARIA TreeView keyboard navigation", () => {
    let state = createEmptyFileTreeState({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: "ws-1::",
    });
    state = applyDirectoryListing(state, {
      relativeDir: "",
      entries: [
        {
          name: "src",
          relativePath: "src",
          kind: "directory",
          isSymlink: false,
          hidden: false,
          ignored: false,
          sizeBytes: null,
        },
        {
          name: "README.md",
          relativePath: "README.md",
          kind: "file",
          isSymlink: false,
          hidden: false,
          ignored: false,
          sizeBytes: 120,
        },
      ],
      truncated: false,
      maxEntries: 2000,
    });
    state = applyDirectoryListing(state, {
      relativeDir: "src",
      entries: [
        {
          name: "main.rs",
          relativePath: "src/main.rs",
          kind: "file",
          isSymlink: false,
          hidden: false,
          ignored: false,
          sizeBytes: 400,
        },
      ],
      truncated: false,
      maxEntries: 2000,
    });
    state = { ...state, expandedDirs: new Set(["src"]) };

    const rows = flattenVisibleTreeRows(buildTreeNodes(state));
    expect(
      rows.map((r) => ({
        id: r.node.id,
        level: r.level,
        parentId: r.parentId,
        posInSet: r.posInSet,
        setSize: r.setSize,
      })),
    ).toEqual([
      { id: "src", level: 1, parentId: null, posInSet: 1, setSize: 2 },
      { id: "src/main.rs", level: 2, parentId: "src", posInSet: 1, setSize: 1 },
      { id: "README.md", level: 1, parentId: null, posInSet: 2, setSize: 2 },
    ]);

    // Expanded dir + ArrowRight moves into first child; ArrowLeft from child moves back to parent.
    expect(
      resolveTreeKeyAction({
        key: "ArrowRight",
        rows,
        activeIndex: 0,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "focus", index: 1, path: "src/main.rs" });

    expect(
      resolveTreeKeyAction({
        key: "ArrowLeft",
        rows,
        activeIndex: 1,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "focus", index: 0, path: "src" });

    // Expanded dir + ArrowLeft collapses; Enter on file opens it.
    expect(
      resolveTreeKeyAction({
        key: "ArrowLeft",
        rows,
        activeIndex: 0,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "toggleDir", path: "src" });

    expect(
      resolveTreeKeyAction({
        key: "Enter",
        rows,
        activeIndex: 2,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "openFile", path: "README.md" });

    // End / Home jump cleanly to boundary rows.
    expect(
      resolveTreeKeyAction({
        key: "End",
        rows,
        activeIndex: 0,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "focus", index: 2, path: "README.md" });

    // Unselected tree: ArrowDown selects row 0 (never skips to row 1), ArrowUp selects last row.
    expect(
      resolveTreeKeyAction({
        key: "ArrowDown",
        rows,
        activeIndex: -1,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "focus", index: 0, path: "src" });
    expect(
      resolveTreeKeyAction({
        key: "ArrowUp",
        rows,
        activeIndex: -1,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "focus", index: 2, path: "README.md" });

    // Buffered case-insensitive typeahead cycles forward and matches multi-char prefixes.
    expect(
      findTreeTypeaheadMatch({ rows, activeIndex: -1, query: "r" }),
    ).toEqual({ index: 2, path: "README.md" });
    expect(
      findTreeTypeaheadMatch({ rows, activeIndex: 0, query: "ma" }),
    ).toEqual({ index: 1, path: "src/main.rs" });
    expect(
      findTreeTypeaheadMatch({ rows, activeIndex: 2, query: "s" }),
    ).toEqual({ index: 0, path: "src" });
    expect(
      findTreeTypeaheadMatch({ rows, activeIndex: 0, query: "zzz" }),
    ).toBeNull();
  });

  test("resolves F2 rename, Delete/Cmd+Backspace trash, and suppresses keys while editing", () => {
    let state = createEmptyFileTreeState({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: "ws-1::",
    });
    state = applyDirectoryListing(state, {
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
          sizeBytes: 10,
          hidden: false,
          ignored: false,
          isSymlink: false,
        },
      ],
    });
    const rows = flattenVisibleTreeRows(buildTreeNodes(state));

    expect(
      resolveTreeKeyAction({
        key: "F2",
        rows,
        activeIndex: 1,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "rename", path: "README.md" });

    expect(
      resolveTreeKeyAction({
        key: "Delete",
        rows,
        activeIndex: 1,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "trash", path: "README.md" });

    expect(
      resolveTreeKeyAction({
        key: "Backspace",
        metaKey: true,
        rows,
        activeIndex: 0,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "trash", path: "src" });

    expect(
      resolveTreeKeyAction({
        key: "Backspace",
        metaKey: false,
        rows,
        activeIndex: 0,
        expandedDirs: state.expandedDirs,
      }),
    ).toBeNull();

    expect(
      resolveTreeKeyAction({
        key: "F2",
        isEditing: true,
        rows,
        activeIndex: 1,
        expandedDirs: state.expandedDirs,
      }),
    ).toBeNull();

    // Shift+F10 and ContextMenu open the row context menu; plain F10, empty trees, and editing are ignored.
    expect(
      resolveTreeKeyAction({
        key: "F10",
        shiftKey: true,
        rows,
        activeIndex: 1,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "contextMenu", index: 1, path: "README.md" });

    expect(
      resolveTreeKeyAction({
        key: "ContextMenu",
        rows,
        activeIndex: 1,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "contextMenu", index: 1, path: "README.md" });

    expect(
      resolveTreeKeyAction({
        key: "F10",
        shiftKey: false,
        rows,
        activeIndex: 1,
        expandedDirs: state.expandedDirs,
      }),
    ).toBeNull();

    expect(
      resolveTreeKeyAction({
        key: "ContextMenu",
        rows,
        activeIndex: -1,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "contextMenu", index: 0, path: "src" });

    expect(
      resolveTreeKeyAction({
        key: "F10",
        shiftKey: true,
        rows,
        activeIndex: -1,
        expandedDirs: state.expandedDirs,
      }),
    ).toEqual({ type: "contextMenu", index: 0, path: "src" });

    expect(
      resolveTreeKeyAction({
        key: "F10",
        shiftKey: true,
        isEditing: true,
        rows,
        activeIndex: 1,
        expandedDirs: state.expandedDirs,
      }),
    ).toBeNull();

    expect(
      resolveTreeKeyAction({
        key: "ContextMenu",
        isEditing: true,
        rows,
        activeIndex: 1,
        expandedDirs: state.expandedDirs,
      }),
    ).toBeNull();

    expect(
      resolveTreeKeyAction({
        key: "ContextMenu",
        rows: [],
        activeIndex: -1,
        expandedDirs: state.expandedDirs,
      }),
    ).toBeNull();
  });

  test("validates inline entry names, stem selection, target dirs, virtual rows, and post-trash focus", () => {
    expect(computeRenameSelectionRange("App.tsx", "file")).toEqual([0, 3]);
    expect(computeRenameSelectionRange(".env", "file")).toEqual([0, 4]);
    expect(computeRenameSelectionRange("components", "directory")).toEqual([
      0, 10,
    ]);

    expect(
      validateInlineEntryName("components/cards/EmptyCard.tsx", "create"),
    ).toEqual({ ok: true, normalized: "components/cards/EmptyCard.tsx" });
    expect(validateInlineEntryName("", "create")).toEqual({
      ok: false,
      errorKey: "files.invalidEntryNameEmpty",
    });
    expect(validateInlineEntryName("../secret.txt", "create")).toEqual({
      ok: false,
      errorKey: "files.invalidEntryNameSegment",
    });
    expect(validateInlineEntryName("sub/file.ts", "rename")).toEqual({
      ok: false,
      errorKey: "files.invalidEntryNameSlash",
    });
    expect(validateInlineEntryName(".git/config", "create")).toEqual({
      ok: false,
      errorKey: "files.invalidEntryNameGit",
    });
    expect(validateInlineEntryName("GIT~1", "rename")).toEqual({
      ok: false,
      errorKey: "files.invalidEntryNameGit",
    });

    const childrenByDir = {
      "": [
        {
          relativePath: "src",
          name: "src",
          kind: "directory" as const,
          sizeBytes: null,
          hidden: false,
          ignored: false,
          isSymlink: false,
        },
        {
          relativePath: "README.md",
          name: "README.md",
          kind: "file" as const,
          sizeBytes: 10,
          hidden: false,
          ignored: false,
          isSymlink: false,
        },
      ],
      src: [
        {
          relativePath: "src/main.ts",
          name: "main.ts",
          kind: "file" as const,
          sizeBytes: 12,
          hidden: false,
          ignored: false,
          isSymlink: false,
        },
      ],
    };
    expect(resolveCreateTargetDir(null, childrenByDir)).toBe("");
    expect(resolveCreateTargetDir("src", childrenByDir)).toBe("src");
    expect(resolveCreateTargetDir("src/main.ts", childrenByDir)).toBe("src");
    expect(resolveCreateTargetDir("README.md", childrenByDir)).toBe("");

    let state = createEmptyFileTreeState({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: "ws-1::",
    });
    state = applyDirectoryListing(state, {
      relativeDir: "",
      truncated: false,
      maxEntries: 2000,
      entries: childrenByDir[""],
    });
    state = applyDirectoryListing(state, {
      relativeDir: "src",
      truncated: false,
      maxEntries: 2000,
      entries: childrenByDir.src,
    });
    state = { ...state, expandedDirs: new Set(["src"]) };
    const rows = flattenVisibleTreeRows(buildTreeNodes(state));

    const withNestedCreate = buildVirtualizedTreeRows(rows, {
      mode: "create",
      kind: "file",
      parentDir: "src",
    });
    expect(withNestedCreate[1]).toEqual({
      kind: "inlineCreate",
      id: "__inline_create__:src:file",
      parentDir: "src",
      entryKind: "file",
      level: 2,
    });

    expect(resolveNextFocusPathAfterTrash(rows, "src")).toBe("README.md");
    expect(resolveNextFocusPathAfterTrash(rows, "README.md")).toBe(
      "src/main.ts",
    );
  });
});
