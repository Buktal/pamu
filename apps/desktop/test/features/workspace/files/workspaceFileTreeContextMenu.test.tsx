/**
 * Component and hook tests for keyboard-accessible workspace file tree context menus.
 * Verifies Shift+F10 / ContextMenu opening, virtualized row rect anchoring and container fallback,
 * pointer right-click anchor reset, Escape focus restoration, and focus handoff to inline edit or
 * trash confirmation dialogs.
 */

import { afterEach, describe, expect, test } from "bun:test";
import "@/i18n";
import type { WorkspaceDirectoryEntry } from "@pamu/contracts";
import { act, createElement, isValidElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  applyDirectoryListing,
  buildTreeNodes,
  buildVirtualizedTreeRows,
  createEmptyFileTreeState,
  flattenVisibleTreeRows,
  resolveTreeKeyAction,
} from "@/features/workspace/file-tree/fileTreeModel";
import {
  type FileTreeContextMenuAnchor,
  type UseWorkspaceFileTreeContextMenuOptions,
  useWorkspaceFileTreeContextMenu,
} from "@/features/workspace/file-tree/useWorkspaceFileTreeContextMenu";
import { WorkspaceFileTreeContextMenu } from "@/features/workspace/file-tree/WorkspaceFileTreeContextMenu";

function makeRect(
  x: number,
  y: number,
  width: number,
  height: number,
): DOMRect {
  return {
    x,
    y,
    width,
    height,
    top: y,
    left: x,
    right: x + width,
    bottom: y + height,
    toJSON() {
      return { x, y, width, height };
    },
  } as DOMRect;
}

function makeSampleRows() {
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
        sizeBytes: 120,
        hidden: false,
        ignored: false,
        isSymlink: false,
      },
    ],
  });
  const rows = flattenVisibleTreeRows(buildTreeNodes(state));
  const virtualRows = buildVirtualizedTreeRows(rows, null);
  return { rows, virtualRows, expandedDirs: state.expandedDirs };
}

function createHookContainer(): HTMLElement {
  const ownerDocument = {
    nodeType: 9,
    defaultView: null,
    addEventListener() {},
    removeEventListener() {},
  };
  return {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    textContent: "",
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLElement;
}

interface FakeRowElement {
  path: string;
  rect: DOMRect;
  getAttribute: (name: string) => string | null;
  getBoundingClientRect: () => DOMRect;
}

function createFakeRow(path: string, rect: DOMRect): FakeRowElement {
  return {
    path,
    rect,
    getAttribute: (name: string) =>
      name === "data-tree-row-path" ? path : null,
    getBoundingClientRect: () => rect,
  };
}

interface FakeScrollContainer {
  scrollTop: number;
  rows: FakeRowElement[];
  rect: DOMRect;
  focusCalls: Array<FocusOptions | undefined>;
  querySelectorAll: (selector: string) => FakeRowElement[];
  getBoundingClientRect: () => DOMRect;
  focus: (options?: FocusOptions) => void;
}

function createFakeScrollContainer(
  rows: FakeRowElement[],
  rect = makeRect(10, 20, 240, 400),
): FakeScrollContainer {
  return {
    scrollTop: 0,
    rows,
    rect,
    focusCalls: [],
    querySelectorAll(selector: string) {
      return selector === "[data-tree-row-path]" ? this.rows : [];
    },
    getBoundingClientRect() {
      return this.rect;
    },
    focus(options?: FocusOptions) {
      this.focusCalls.push(options);
    },
  };
}

function readAnchorRect(anchor: FileTreeContextMenuAnchor): DOMRect | null {
  if (
    !anchor ||
    typeof anchor !== "object" ||
    !("getBoundingClientRect" in anchor)
  ) {
    return null;
  }
  return anchor.getBoundingClientRect() as DOMRect;
}

function ContextMenuHookHarness({
  options,
  onValue,
}: {
  options: UseWorkspaceFileTreeContextMenuOptions;
  onValue: (value: ReturnType<typeof useWorkspaceFileTreeContextMenu>) => void;
}) {
  onValue(useWorkspaceFileTreeContextMenu(options));
  return null;
}

function ContextMenuPropsProbe({
  anchor,
  onRendered,
}: {
  anchor: FileTreeContextMenuAnchor;
  onRendered: (
    element: ReturnType<typeof WorkspaceFileTreeContextMenu>,
  ) => void;
}) {
  onRendered(
    WorkspaceFileTreeContextMenu({
      entry: null,
      anchor,
      finalFocus: false,
      onStartCreate: () => {},
      onCopyRelativePath: () => {},
      onCopyAbsolutePath: () => {},
      onRevealInFileManager: () => {},
      onOpenExternal: () => {},
      onInsertMention: () => {},
    }),
  );
  return null;
}

describe("useWorkspaceFileTreeContextMenu", () => {
  let root: Root | null = null;
  const originalWindow = globalThis.window;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;
  const originalActFlag = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;

  afterEach(async () => {
    try {
      if (root) {
        await act(async () => {
          root?.unmount();
        });
      }
    } finally {
      root = null;
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        Object.defineProperty(globalThis, "window", {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
      }
      globalThis.requestAnimationFrame = originalRaf;
      globalThis.cancelAnimationFrame = originalCancelRaf;
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = originalActFlag;
    }
  });

  async function mountHook(options: UseWorkspaceFileTreeContextMenuOptions) {
    Object.defineProperty(globalThis, "window", {
      value: { HTMLIFrameElement: class {} },
      configurable: true,
      writable: true,
    });
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    let latest!: ReturnType<typeof useWorkspaceFileTreeContextMenu>;
    root = createRoot(createHookContainer());
    await act(async () => {
      root?.render(
        createElement(ContextMenuHookHarness, {
          options,
          onValue: (value) => {
            latest = value;
          },
        }),
      );
    });
    return {
      get current() {
        return latest;
      },
    };
  }

  test("opens menu via keyboard anchored to active row rect and restores tree focus on Escape close", async () => {
    const { rows, virtualRows, expandedDirs } = makeSampleRows();
    const readmeRect = makeRect(24, 96, 200, 28);
    const scrollEl = createFakeScrollContainer([
      createFakeRow("src", makeRect(24, 68, 200, 28)),
      createFakeRow("README.md", readmeRect),
    ]);
    const selected: string[] = [];
    const scrolledIndices: number[] = [];

    const hook = await mountHook({
      rows,
      virtualRows,
      scrollRef: { current: scrollEl as unknown as HTMLDivElement },
      scrollToIndex: (index) => scrolledIndices.push(index),
      onSelectPath: (path) => selected.push(path),
    });

    const action = resolveTreeKeyAction({
      key: "F10",
      shiftKey: true,
      rows,
      activeIndex: 1,
      expandedDirs,
    });
    expect(action).toEqual({
      type: "contextMenu",
      index: 1,
      path: "README.md",
    });

    await act(async () => {
      if (action?.type === "contextMenu") {
        hook.current.openKeyboardContextMenu(action.index, action.path);
      }
    });

    expect(selected).toEqual(["README.md"]);
    expect(scrolledIndices).toEqual([1]);
    expect(hook.current.contextMenuOpen).toBe(true);
    expect(hook.current.contextEntry?.relativePath).toBe("README.md");
    expect(readAnchorRect(hook.current.contextMenuAnchor)).toEqual(readmeRect);

    // Closing the menu (e.g. Escape) clears anchor/entry and restores focus to the tree without scrolling.
    await act(async () => {
      hook.current.handleOpenChange(false);
    });

    expect(hook.current.contextMenuOpen).toBe(false);
    expect(hook.current.contextEntry).toBeNull();
    expect(hook.current.contextMenuAnchor).toBeUndefined();
    expect(scrollEl.focusCalls).toEqual([{ preventScroll: true }]);
  });

  test("scrolls off-screen virtualized row into view, resolves rect on next animation frame, and falls back to container rect", async () => {
    const { rows, virtualRows } = makeSampleRows();
    const containerRect = makeRect(10, 20, 240, 400);
    const scrollEl = createFakeScrollContainer([], containerRect);
    const queuedFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextFrameId;
      nextFrameId += 1;
      queuedFrames.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      queuedFrames.delete(id);
    };

    const hook = await mountHook({
      rows,
      virtualRows,
      scrollRef: { current: scrollEl as unknown as HTMLDivElement },
      scrollToIndex: () => {
        scrollEl.scrollTop = 120;
      },
      onSelectPath: () => {},
    });

    // Row not yet mounted when scrollToIndex runs -> waits for next animation frame.
    await act(async () => {
      hook.current.openKeyboardContextMenu(1, "README.md");
    });
    expect(hook.current.contextMenuOpen).toBe(false);
    expect(queuedFrames.size).toBe(1);

    // Mount the row before the animation frame fires -> anchors to newly mounted row rect.
    const mountedRect = makeRect(24, 140, 200, 28);
    scrollEl.rows = [createFakeRow("README.md", mountedRect)];
    await act(async () => {
      for (const cb of [...queuedFrames.values()]) cb(16);
      queuedFrames.clear();
    });
    expect(hook.current.contextMenuOpen).toBe(true);
    expect(readAnchorRect(hook.current.contextMenuAnchor)).toEqual(mountedRect);

    // Close and trigger again when row stays unmounted -> falls back to scrollRef.current rect.
    scrollEl.rows = [];
    await act(async () => {
      hook.current.handleOpenChange(false);
    });
    await act(async () => {
      hook.current.openKeyboardContextMenu(1, "README.md");
    });
    await act(async () => {
      for (const cb of [...queuedFrames.values()]) cb(32);
      queuedFrames.clear();
    });
    expect(hook.current.contextMenuOpen).toBe(true);
    expect(readAnchorRect(hook.current.contextMenuAnchor)).toEqual(
      containerRect,
    );
  });

  test("resets keyboard anchor to undefined on pointer right-click handlers", async () => {
    const { rows, virtualRows } = makeSampleRows();
    const scrollEl = createFakeScrollContainer([
      createFakeRow("README.md", makeRect(24, 96, 200, 28)),
    ]);

    const hook = await mountHook({
      rows,
      virtualRows,
      scrollRef: { current: scrollEl as unknown as HTMLDivElement },
      scrollToIndex: () => {},
      onSelectPath: () => {},
      onStartCreate: () => {},
    });

    await act(async () => {
      hook.current.openKeyboardContextMenu(1, "README.md");
    });
    expect(hook.current.contextMenuAnchor).toBeDefined();

    // Pointer right-click on a row clears the keyboard anchor.
    await act(async () => {
      const entry = rows[0]?.node.entry;
      if (entry) hook.current.openRowPointerContextMenu(entry);
    });
    expect(hook.current.contextMenuOpen).toBe(true);
    expect(hook.current.contextEntry?.relativePath).toBe("src");
    expect(hook.current.contextMenuAnchor).toBeUndefined();

    // Keyboard open followed by pointer right-click on root whitespace also clears the anchor.
    await act(async () => {
      hook.current.openKeyboardContextMenu(1, "README.md");
    });
    expect(hook.current.contextMenuAnchor).toBeDefined();
    await act(async () => {
      hook.current.openRootPointerContextMenu();
    });
    expect(hook.current.contextMenuOpen).toBe(true);
    expect(hook.current.contextEntry).toBeNull();
    expect(hook.current.contextMenuAnchor).toBeUndefined();
  });

  test("suppresses tree focus restoration when handing off to inline edit or trash dialog", async () => {
    const { rows, virtualRows } = makeSampleRows();
    const scrollEl = createFakeScrollContainer([
      createFakeRow("README.md", makeRect(24, 96, 200, 28)),
    ]);
    const startedCreates: Array<{ kind: string; parentDir?: string }> = [];
    const startedRenames: WorkspaceDirectoryEntry[] = [];
    const requestedTrashes: WorkspaceDirectoryEntry[] = [];

    const hook = await mountHook({
      rows,
      virtualRows,
      scrollRef: { current: scrollEl as unknown as HTMLDivElement },
      scrollToIndex: () => {},
      onSelectPath: () => {},
      onStartCreate: (kind, parentDir) =>
        startedCreates.push({ kind, parentDir }),
      onStartRename: (entry) => startedRenames.push(entry),
      onRequestTrash: (entry) => requestedTrashes.push(entry),
    });

    const entry = rows[1]?.node.entry;
    expect(entry).toBeDefined();
    if (!entry) return;

    // Rename handoff suppresses focus restore on the following close.
    await act(async () => {
      hook.current.openKeyboardContextMenu(1, "README.md");
    });
    await act(async () => {
      hook.current.handleStartRename?.(entry);
      hook.current.handleOpenChange(false);
    });
    expect(startedRenames).toEqual([entry]);
    expect(scrollEl.focusCalls).toEqual([]);

    // New File / Folder handoff suppresses focus restore.
    await act(async () => {
      hook.current.openKeyboardContextMenu(1, "README.md");
    });
    await act(async () => {
      hook.current.handleStartCreate?.("file", "");
      hook.current.handleOpenChange(false);
    });
    expect(startedCreates).toEqual([{ kind: "file", parentDir: "" }]);
    expect(scrollEl.focusCalls).toEqual([]);

    // Trash dialog handoff suppresses focus restore.
    await act(async () => {
      hook.current.openKeyboardContextMenu(1, "README.md");
    });
    await act(async () => {
      hook.current.handleRequestTrash?.(entry);
      hook.current.handleOpenChange(false);
    });
    expect(requestedTrashes).toEqual([entry]);
    expect(scrollEl.focusCalls).toEqual([]);

    // Subsequent Escape close restores focus normally (flag was reset).
    await act(async () => {
      hook.current.openKeyboardContextMenu(1, "README.md");
    });
    await act(async () => {
      hook.current.handleOpenChange(false);
    });
    expect(scrollEl.focusCalls).toEqual([{ preventScroll: true }]);
  });
});

describe("WorkspaceFileTreeContextMenu", () => {
  let root: Root | null = null;
  const originalWindow = globalThis.window;
  const originalActFlag = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;

  afterEach(async () => {
    try {
      if (root) {
        await act(async () => {
          root?.unmount();
        });
      }
    } finally {
      root = null;
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        Object.defineProperty(globalThis, "window", {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
      }
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = originalActFlag;
    }
  });

  test("accepts and forwards anchor and finalFocus props to AppContextMenuContent", async () => {
    Object.defineProperty(globalThis, "window", {
      value: { HTMLIFrameElement: class {} },
      configurable: true,
      writable: true,
    });
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;

    const anchor = {
      getBoundingClientRect: () => makeRect(12, 48, 180, 28),
    };
    const captured: {
      element: ReturnType<typeof WorkspaceFileTreeContextMenu> | null;
    } = { element: null };

    root = createRoot(createHookContainer());
    await act(async () => {
      root?.render(
        createElement(ContextMenuPropsProbe, {
          anchor,
          onRendered: (element) => {
            captured.element = element;
          },
        }),
      );
    });

    expect(isValidElement(captured.element)).toBe(true);
    if (!isValidElement(captured.element)) return;
    const props = captured.element.props as {
      anchor?: FileTreeContextMenuAnchor;
      finalFocus?: boolean;
    };
    expect(props.anchor).toBe(anchor);
    expect(props.finalFocus).toBe(false);
  });
});
