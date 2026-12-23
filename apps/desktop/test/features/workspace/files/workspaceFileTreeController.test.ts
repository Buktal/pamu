/**
 * Headless unit tests for `workspaceFileTreeController.ts`:
 * - Workspace-switch generation cancellation (stale resolves & rejections dropped)
 * - Per-directory monotonic request versioning (stale overlapping directory response dropped)
 * - Lazy expand/collapse without duplicate loads and `onExpandedDirsChanged` notifications
 * - Sequential ancestor reveal, file selection callback, and mid-reveal workspace-switch cancellation
 * - Manual `refreshAll`, silent watcher/focus refresh pruning removed subtrees, error recovery, and `dispose()`
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  WorkspaceDirectoryEntry,
  WorkspaceDirectoryListing,
} from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { createWorkspaceFileTreeController } from "@/features/workspace/file-tree/workspaceFileTreeController";
import { buildExecutionRootKey } from "@/lib/executionRoot";

afterEach(() => {
  resetTestTransports();
});

// Builds a main-directory execution root descriptor for workspace file tree tests.
function mainRoot(workspaceId: string) {
  return {
    workspaceId,
    worktreePath: null,
    rootKey: buildExecutionRootKey(workspaceId, null),
  };
}

// Builds a deferred promise with explicit resolve/reject handles for race and cancellation tests.
function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Builds a minimal WorkspaceDirectoryEntry fixture for tree controller tests.
function makeEntry(
  relativePath: string,
  kind: "file" | "directory",
): WorkspaceDirectoryEntry {
  const name = relativePath.split("/").pop() ?? relativePath;
  return {
    relativePath,
    name,
    kind,
    sizeBytes: kind === "file" ? 42 : null,
    hidden: false,
    ignored: false,
    isSymlink: false,
  };
}

// Builds a single-level WorkspaceDirectoryListing fixture.
function makeListing(
  relativeDir: string,
  entries: WorkspaceDirectoryEntry[],
  truncated = false,
): WorkspaceDirectoryListing {
  return {
    relativeDir,
    truncated,
    maxEntries: 2000,
    entries,
  };
}

describe("workspaceFileTreeController — headless directory-loading state machine", () => {
  test("cancels stale in-flight directory responses and rejections across workspace switches", async () => {
    const ws1Root = createDeferred<WorkspaceDirectoryListing>();
    const ws1Child = createDeferred<WorkspaceDirectoryListing>();
    const rechecked: string[] = [];

    installTestTransports({
      agent: {
        listWorkspaceDirectory: async ({ workspaceId, relativeDir }) => {
          if (workspaceId === "ws-1" && relativeDir === null) {
            return ws1Root.promise;
          }
          if (workspaceId === "ws-1" && relativeDir === "src") {
            return ws1Child.promise;
          }
          return makeListing(relativeDir ?? "", [
            makeEntry("README.md", "file"),
          ]);
        },
      },
    });

    const controller = createWorkspaceFileTreeController({
      onRefreshPreviews: (rootKey) => {
        rechecked.push(rootKey);
      },
    });

    const root1 = mainRoot("ws-1");
    const root2 = mainRoot("ws-2");
    const bindWs1 = controller.getState().bindExecutionRoot(root1);
    const staleChild = controller.getState().loadDirectory(root1, "src");

    // Switch to ws-2 before ws-1 resolves.
    await controller.getState().bindExecutionRoot(root2);
    expect(controller.getState().tree.workspaceId).toBe("ws-2");
    expect(controller.getState().tree.childrenByDir[""]?.[0]?.name).toBe(
      "README.md",
    );
    expect(rechecked).toEqual([]);

    // Late resolve and late rejection from ws-1 MUST be discarded completely.
    ws1Root.resolve(makeListing("", [makeEntry("stale.ts", "file")]));
    ws1Child.reject(new Error("stale ws-1 error"));
    await Promise.all([bindWs1, staleChild]);

    const state = controller.getState().tree;
    expect(state.workspaceId).toBe("ws-2");
    expect(state.childrenByDir[""]?.map((e) => e.name)).toEqual(["README.md"]);
    expect(state.errorByDir.src).toBeUndefined();
    expect(state.loadedDirs.has("src")).toBe(false);
  });

  test("drops stale responses via per-directory request versioning when a newer refresh finishes first", async () => {
    const slowFirst = createDeferred<WorkspaceDirectoryListing>();
    const fastSecond = createDeferred<WorkspaceDirectoryListing>();
    let srcCalls = 0;

    installTestTransports({
      agent: {
        listWorkspaceDirectory: async ({ relativeDir }) => {
          if (relativeDir === null) {
            return makeListing("", [makeEntry("src", "directory")]);
          }
          if (relativeDir === "src") {
            srcCalls += 1;
            return srcCalls === 1 ? slowFirst.promise : fastSecond.promise;
          }
          return makeListing(relativeDir ?? "", []);
        },
      },
    });

    const controller = createWorkspaceFileTreeController();
    const root1 = mainRoot("ws-1");
    await controller.getState().bindExecutionRoot(root1);

    const firstReq = controller
      .getState()
      .loadDirectory(root1, "src", { force: true });
    const secondReq = controller
      .getState()
      .loadDirectory(root1, "src", { force: true });

    // Newer request settles first with fresh contents.
    fastSecond.resolve(makeListing("src", [makeEntry("src/fresh.ts", "file")]));
    expect(await secondReq).toBe(true);
    expect(
      controller.getState().tree.childrenByDir.src?.map((e) => e.relativePath),
    ).toEqual(["src/fresh.ts"]);

    // Older request settles late with stale contents -> must be ignored.
    slowFirst.resolve(makeListing("src", [makeEntry("src/stale.ts", "file")]));
    expect(await firstReq).toBe(false);
    expect(
      controller.getState().tree.childrenByDir.src?.map((e) => e.relativePath),
    ).toEqual(["src/fresh.ts"]);
  });

  test("lazily loads newly expanded directories once and toggles expansion cleanly", async () => {
    const fetchedDirs: Array<string | null> = [];
    const expandedNotified: string[] = [];

    installTestTransports({
      agent: {
        listWorkspaceDirectory: async ({ relativeDir }) => {
          const normalizedDir = relativeDir ?? null;
          fetchedDirs.push(normalizedDir);
          if (normalizedDir === null) {
            return makeListing("", [makeEntry("src", "directory")]);
          }
          return makeListing(normalizedDir, [
            makeEntry("src/index.ts", "file"),
          ]);
        },
      },
    });

    const controller = createWorkspaceFileTreeController({
      onExpandedDirsChanged: (rootKey) => expandedNotified.push(rootKey),
    });

    const root1 = mainRoot("ws-1");
    await controller.getState().bindExecutionRoot(root1);
    expect(fetchedDirs).toEqual([null]);

    // First expand loads `src` lazily.
    controller.getState().toggleDirectory("src");
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getState().tree.expandedDirs.has("src")).toBe(true);
    expect(controller.getState().tree.loadedDirs.has("src")).toBe(true);
    expect(fetchedDirs).toEqual([null, "src"]);
    expect(expandedNotified).toEqual([root1.rootKey]);

    // Collapsing and re-expanding an already-loaded directory must NOT trigger a redundant fetch.
    controller.getState().toggleDirectory("src");
    expect(controller.getState().tree.expandedDirs.has("src")).toBe(false);
    controller.getState().toggleDirectory("src");
    await Promise.resolve();
    expect(controller.getState().tree.expandedDirs.has("src")).toBe(true);
    expect(fetchedDirs).toEqual([null, "src"]);

    // `selectPath` sets selection and clears any search highlight.
    controller.getState().selectPath("./src/index.ts");
    expect(controller.getState().tree.selectedPath).toBe("src/index.ts");
    expect(controller.getState().tree.highlightedPath).toBeNull();
  });

  test("sequentially loads unloaded ancestors on revealMatch, opens files only, and cancels mid-reveal on workspace switch", async () => {
    const loadOrder: Array<string | null> = [];
    const selectedFiles: string[] = [];
    const slowNested = createDeferred<WorkspaceDirectoryListing>();
    let blockDeepNested = false;

    const listings: Record<string, WorkspaceDirectoryListing> = {
      "": makeListing("", [makeEntry("apps", "directory")]),
      apps: makeListing("apps", [makeEntry("apps/ui", "directory")]),
      "apps/ui": makeListing("apps/ui", [
        makeEntry("apps/ui/App.tsx", "file"),
        makeEntry("apps/ui/sub", "directory"),
      ]),
    };

    installTestTransports({
      agent: {
        listWorkspaceDirectory: async ({ relativeDir }) => {
          loadOrder.push(relativeDir ?? null);
          const key = relativeDir ?? "";
          if (blockDeepNested && key === "apps/ui") {
            return slowNested.promise;
          }
          return listings[key] ?? makeListing(key, []);
        },
      },
    });

    const controller = createWorkspaceFileTreeController({
      onSelectFile: (path) => selectedFiles.push(path),
    });

    await controller.getState().bindExecutionRoot(mainRoot("ws-1"));
    loadOrder.length = 0;

    // Root is already loaded, so reveal fetches `apps` then `apps/ui` in order.
    await controller.getState().revealMatch({
      relativePath: "apps/ui/App.tsx",
      label: "App.tsx",
      kind: "file",
    });

    expect(loadOrder).toEqual(["apps", "apps/ui"]);
    expect(controller.getState().tree.expandedDirs.has("apps")).toBe(true);
    expect(controller.getState().tree.expandedDirs.has("apps/ui")).toBe(true);
    expect(controller.getState().tree.selectedPath).toBe("apps/ui/App.tsx");
    expect(controller.getState().tree.highlightedPath).toBe("apps/ui/App.tsx");
    expect(controller.getState().revealTarget).toEqual({
      path: "apps/ui/App.tsx",
      nonce: 1,
    });
    expect(selectedFiles).toEqual(["apps/ui/App.tsx"]);

    // Revealing a directory bumps revealTarget nonce without invoking `onSelectFile`.
    loadOrder.length = 0;
    await controller.getState().revealMatch({
      relativePath: "apps/ui/sub",
      label: "sub",
      kind: "directory",
    });
    expect(loadOrder).toEqual([]);
    expect(controller.getState().revealTarget).toEqual({
      path: "apps/ui/sub",
      nonce: 2,
    });
    expect(selectedFiles).toEqual(["apps/ui/App.tsx"]);

    // Mid-reveal workspace switch cancels the old reveal before it can update selection or open files.
    blockDeepNested = true;
    await controller.getState().bindExecutionRoot(mainRoot("ws-2"));
    const pendingReveal = controller.getState().revealMatch({
      relativePath: "apps/ui/App.tsx",
      label: "App.tsx",
      kind: "file",
    });
    await Promise.resolve();
    await Promise.resolve();

    await controller.getState().bindExecutionRoot(mainRoot("ws-3"));
    slowNested.resolve(listings["apps/ui"] ?? makeListing("apps/ui", []));
    await pendingReveal;

    expect(controller.getState().tree.workspaceId).toBe("ws-3");
    expect(controller.getState().revealTarget).toBeNull();
    expect(selectedFiles).toEqual(["apps/ui/App.tsx"]);
  });

  test("prunes removed subdirectories on refreshAll and watcher signals, handles errors, and stops on dispose", async () => {
    let rootEntries = [
      makeEntry("src", "directory"),
      makeEntry("docs", "directory"),
    ];
    let shouldFailDocs = true;
    let filesRefreshedCount = 0;
    const recheckedWorkspaces: string[] = [];
    const expandedChangedCalls: string[] = [];

    installTestTransports({
      agent: {
        listWorkspaceDirectory: async ({ relativeDir }) => {
          if (relativeDir === null) {
            return makeListing("", rootEntries);
          }
          if (relativeDir === "docs" && shouldFailDocs) {
            throw new Error("Permission denied");
          }
          const dir = relativeDir ?? "";
          return makeListing(dir, [makeEntry(`${dir}/file.ts`, "file")]);
        },
      },
    });

    const controller = createWorkspaceFileTreeController({
      onFilesRefreshed: () => {
        filesRefreshedCount += 1;
      },
      onRefreshPreviews: (rootKey) => {
        recheckedWorkspaces.push(rootKey);
      },
      onExpandedDirsChanged: (rootKey) => {
        expandedChangedCalls.push(rootKey);
      },
    });

    const root1 = mainRoot("ws-1");
    await controller.getState().bindExecutionRoot(root1);
    controller.getState().setExpandedDirs(new Set(["src", "docs"]));
    await Promise.resolve();
    await Promise.resolve();

    // `docs` recorded its load error while `src` loaded cleanly.
    expect(controller.getState().tree.loadedDirs.has("src")).toBe(true);
    expect(controller.getState().tree.errorByDir.docs).toContain(
      "Permission denied",
    );

    // Retry loading `docs` after permission recovers.
    shouldFailDocs = false;
    expect(
      await controller.getState().loadDirectory(root1, "docs", {
        force: true,
      }),
    ).toBe(true);
    expect(controller.getState().tree.errorByDir.docs).toBeUndefined();
    expect(controller.getState().tree.loadedDirs.has("docs")).toBe(true);

    // Externally remove `src`, then trigger silent watcher event on root `""` -> prunes `src` subtree & notifies expanded-dir change.
    rootEntries = [makeEntry("docs", "directory")];
    const expandedBeforePrune = expandedChangedCalls.length;
    await controller.getState().handleWatchDirsChanged([""]);
    expect(controller.getState().tree.loadedDirs.has("src")).toBe(false);
    expect(controller.getState().tree.expandedDirs.has("src")).toBe(false);
    expect(controller.getState().tree.childrenByDir.src).toBeUndefined();
    expect(expandedChangedCalls.length).toBeGreaterThan(expandedBeforePrune);
    expect(filesRefreshedCount).toBe(1);

    // Manual `refreshAll` sets and clears `isRefreshing`, triggers `onFilesRefreshed`, and rechecks tabs.
    const observedRefreshing: boolean[] = [];
    const unsub = controller.subscribe((s) =>
      observedRefreshing.push(s.isRefreshing),
    );
    await controller.getState().refreshAll();
    unsub();
    expect(observedRefreshing).toContain(true);
    expect(controller.getState().isRefreshing).toBe(false);
    expect(filesRefreshedCount).toBe(2);
    expect(recheckedWorkspaces).toEqual([root1.rootKey]);

    // `dispose()` cancels any subsequent in-flight response.
    const afterDispose = createDeferred<WorkspaceDirectoryListing>();
    installTestTransports({
      agent: {
        listWorkspaceDirectory: async () => afterDispose.promise,
      },
    });
    const disposableController = createWorkspaceFileTreeController();
    const pendingBind = disposableController
      .getState()
      .bindExecutionRoot(mainRoot("ws-x"));
    disposableController.getState().dispose();
    afterDispose.resolve(makeListing("", [makeEntry("late.ts", "file")]));
    await pendingBind;
    expect(disposableController.getState().tree.loadedDirs.has("")).toBe(false);
  });
});
