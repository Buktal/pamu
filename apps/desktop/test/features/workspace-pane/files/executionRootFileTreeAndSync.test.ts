/**
 * TDD tests verifying ExecutionRoot isolation for the headless file-tree controller,
 * external directory watcher synchronization, and cross-pane file-tree reveal queue.
 */
import { describe, expect, test } from "bun:test";
import {
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceDirectoriesChangedEvent,
  type WorkspaceDirectoryListing,
  type WorkspaceFilePreview,
} from "@pamu/contracts";
import { createWorkspaceFileEditorStore } from "@/features/workspace-pane/file-editor/fileEditorStore";
import { createFileTreeRevealStore } from "@/features/workspace-pane/file-tree/fileTreeRevealStore";
import { createWorkspaceFileTreeController } from "@/features/workspace-pane/file-tree/workspaceFileTreeController";
import { createWorkspaceFileExternalSyncController } from "@/features/workspace-pane/unsaved-guard/fileExternalSync";
import { createExecutionRootTarget } from "@/lib/executionRoot";
import { createEventChannel } from "../../../support/transportHarness";

function makeTextPreview(
  relativePath: string,
  content: string,
  rev: string,
): Extract<WorkspaceFilePreview, { kind: "text" }> {
  return {
    kind: "text",
    relativePath,
    content,
    byteLength: new TextEncoder().encode(content).byteLength,
    lineCount: content.split(/\r?\n/).length,
    truncated: false,
    limitBytes: WORKSPACE_PREVIEW_MAX_BYTES,
    extension: "ts",
    revision: rev,
    modifiedUnixMs: 1_700_000_000_000,
    hasUtf8Bom: false,
    lineEnding: "lf",
  };
}

describe("ExecutionRoot file tree & external directory sync isolation", () => {
  test("forwards worktreePath on directory loads and discards stale responses when switching worktrees in the same workspace", async () => {
    const mainRoot = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      worktreePath: null,
    });
    const wtRoot = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
    });

    let resolveMainRoot!: (listing: WorkspaceDirectoryListing) => void;
    const calls: Array<{
      workspaceId: string;
      worktreePath?: string | null;
      relativeDir: string | null;
    }> = [];
    const recheckedRoots: string[] = [];

    const controller = createWorkspaceFileTreeController({
      transport: {
        listWorkspaceDirectory: async (params) => {
          calls.push({ ...params });
          if (!params.worktreePath) {
            return new Promise<WorkspaceDirectoryListing>((resolve) => {
              resolveMainRoot = resolve;
            });
          }
          return {
            relativeDir: params.relativeDir ?? "",
            entries: [
              {
                relativePath: "wt-only.ts",
                name: "wt-only.ts",
                kind: "file",
                sizeBytes: 12,
                hidden: false,
                ignored: false,
                isSymlink: false,
              },
            ],
            truncated: false,
            maxEntries: 2000,
          };
        },
      },
      onRecheckExecutionRootTabs: (rootKey) => {
        recheckedRoots.push(rootKey);
      },
    });

    const mainBind = controller.getState().bindExecutionRoot(mainRoot);
    await controller.getState().bindExecutionRoot(wtRoot);

    // Late resolution from the main root must be ignored after switching to the worktree.
    resolveMainRoot({
      relativeDir: "",
      entries: [
        {
          relativePath: "main-only.ts",
          name: "main-only.ts",
          kind: "file",
          sizeBytes: 12,
          hidden: false,
          ignored: false,
          isSymlink: false,
        },
      ],
      truncated: false,
      maxEntries: 2000,
    });
    await mainBind;

    expect(calls).toEqual([
      { workspaceId: "ws-1", worktreePath: null, relativeDir: null },
      { workspaceId: "ws-1", worktreePath: "/wt/a/pamu", relativeDir: null },
    ]);
    expect(recheckedRoots).toEqual([mainRoot.rootKey, wtRoot.rootKey]);
    expect(
      controller.getState().tree.childrenByDir[""]?.map((e) => e.relativePath),
    ).toEqual(["wt-only.ts"]);
    expect(controller.getState().tree.rootKey).toBe(wtRoot.rootKey);
  });

  test("filters watcher directory-changed events by execution root so sibling worktree events never refresh current tabs or tree", async () => {
    const wtRootA = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
    });

    const previewReadCalls: Array<{
      workspaceId: string;
      worktreePath?: string | null;
      relativePath: string;
    }> = [];
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async (params) => {
        previewReadCalls.push({ ...params });
        return makeTextPreview(
          params.relativePath,
          `read-${previewReadCalls.length}\n`,
          `rev-${previewReadCalls.length}`,
        );
      },
      writeWorkspaceFile: async () => {
        throw new Error("unused");
      },
    });

    await editorStore.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
      relativePath: "src/index.ts",
    });
    previewReadCalls.length = 0;

    const watchCalls: Array<{
      workspaceId: string | null;
      worktreePath?: string | null;
      relativeDirs: string[];
    }> = [];
    const dirWatchChannel =
      createEventChannel<WorkspaceDirectoriesChangedEvent>();
    const treeRefreshEvents: string[][] = [];

    const sync = createWorkspaceFileExternalSyncController({
      executionRoot: wtRootA,
      editorStore,
      getExpandedDirs: () => new Set(["src"]),
      onWatchDirsChanged: (dirs) => {
        treeRefreshEvents.push([...dirs]);
      },
      watchDirectories: async (params) => {
        watchCalls.push({ ...params });
      },
      subscribeDirectoriesChanged: dirWatchChannel.subscribe,
      subscribeWindowFocus: () => () => {},
      subscribeTurnTerminal: () => () => {},
    });

    await sync.start();
    expect(watchCalls).toEqual([
      {
        workspaceId: "ws-1",
        worktreePath: "/wt/a/pamu",
        relativeDirs: ["", "src"],
      },
    ]);

    // Events for main root or Worktree B of the SAME workspace must be ignored!
    dirWatchChannel.emit({
      workspaceId: "ws-1",
      worktreePath: null,
      executionRootKey: "/repos/pamu",
      relativeDirs: ["src"],
    });
    dirWatchChannel.emit({
      workspaceId: "ws-1",
      worktreePath: "/wt/b/pamu",
      executionRootKey: "/wt/b/pamu",
      relativeDirs: ["src"],
    });
    await sync.flushPendingRechecks();
    expect(treeRefreshEvents).toEqual([]);
    expect(previewReadCalls).toEqual([]);

    // Matching event for Worktree A triggers both tree refresh and silent tab recheck.
    dirWatchChannel.emit({
      workspaceId: "ws-1",
      worktreePath: "/wt/a/pamu",
      executionRootKey: "/wt/a/pamu",
      relativeDirs: ["src"],
    });
    await sync.flushPendingRechecks();
    expect(treeRefreshEvents).toEqual([["src"]]);
    expect(previewReadCalls).toEqual([
      {
        workspaceId: "ws-1",
        worktreePath: "/wt/a/pamu",
        relativePath: "src/index.ts",
      },
    ]);

    sync.dispose();
  });

  test("scopes fileTreeRevealStore requests by execution rootKey", () => {
    const revealStore = createFileTreeRevealStore();
    const wtRoot = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
    });
    revealStore.getState().requestReveal(wtRoot, "src/app.ts");
    expect(revealStore.getState().pendingReveal).toMatchObject({
      workspaceId: "ws-1",
      worktreePath: "/wt/a/pamu",
      rootKey: wtRoot.rootKey,
      path: "src/app.ts",
    });
  });
});
