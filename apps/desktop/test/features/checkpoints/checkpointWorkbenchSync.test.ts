/**
 * Unit and cross-feature integration tests for real-time workbench synchronization after
 * checkpoint restore and interrupted-restore rollback: `fileEditorStore` (clean reload, deleted
 * transition to missing state, untouched dirty drafts, overwritten unsaved tab reset + host
 * `syncUnsavedBuffers`), `workspaceGitStore` immediate cache invalidation & refresh, and
 * file tree parent-directory refresh notification.
 */
import { describe, expect, test } from "bun:test";
import type {
  GitStatusSnapshot,
  UnsavedFileBufferSummary,
  WorkspaceFilePreview,
} from "@pamu/contracts";
import { CommandFailure } from "@/agent/errors";
import {
  collectDirtyPathsForExecutionRoot,
  syncWorkbenchAfterCheckpointMutation,
} from "@/features/checkpoints/checkpointWorkbenchSync";
import { createWorkspaceGitStore } from "@/features/git/workspaceGitStore";
import { createWorkspaceFileEditorStore } from "@/features/workspace-pane/file-editor";

// Builds a text WorkspaceFilePreview fixture for editor synchronization tests.
function makeTextPreview(
  relativePath: string,
  content: string,
  revision: string,
): WorkspaceFilePreview {
  return {
    kind: "text",
    relativePath,
    content,
    byteLength: content.length,
    lineCount: content.split("\n").length,
    truncated: false,
    limitBytes: 8 * 1024 * 1024,
    extension: "ts",
    revision,
    modifiedUnixMs: 1_000,
    hasUtf8Bom: false,
    lineEnding: "lf",
  };
}

// Builds a minimal GitStatusSnapshot fixture for Git store refresh tests.
function makeGitSnapshot(
  workspaceId: string,
  executionRootKey: string,
  unstagedPaths: string[],
): GitStatusSnapshot {
  return {
    workspaceId,
    worktreePath: null,
    executionRootKey,
    summary: {
      available: true,
      reason: null,
      repoRoot: executionRootKey,
      workspacePrefix: null,
      currentBranch: "main",
      detachedHead: false,
      headOid: "abc123",
      upstreamBranch: null,
      aheadCount: 0,
      behindCount: 0,
      defaultBranch: "main",
      remotes: [],
      dirty: unstagedPaths.length > 0,
      unstagedCount: unstagedPaths.length,
      stagedCount: 0,
      conflictedCount: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      userName: "Pamu",
      userEmail: "pamu@local",
      operationInProgress: null,
      writeLeaseBusy: false,
    },
    unstaged: unstagedPaths.map((path) => ({
      path,
      workspaceRelativePath: path,
      originalPath: null,
      kind: "modified",
      additions: 1,
      deletions: 0,
      isBinary: false,
      staged: false,
      conflicted: false,
      untracked: false,
    })),
    staged: [],
  };
}

describe("checkpointWorkbenchSync", () => {
  test("collectDirtyPathsForExecutionRoot returns dirty paths matching normalized execution root", async () => {
    const disk = new Map<string, WorkspaceFilePreview>([
      ["src/clean.ts", makeTextPreview("src/clean.ts", "clean", "rev-1")],
      ["src/dirty.ts", makeTextPreview("src/dirty.ts", "before", "rev-2")],
    ]);
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) => {
        const entry = disk.get(relativePath);
        if (!entry) throw new Error("missing");
        return entry;
      },
      writeWorkspaceFile: async () => {
        throw new Error("unused");
      },
    });

    await editorStore.getState().openFileTab({
      workspaceId: "ws-1",
      workspacePath: "D:\\Repo\\Pamu",
      executionPath: "D:\\Repo\\Pamu",
      relativePath: "src/clean.ts",
    });
    await editorStore.getState().openFileTab({
      workspaceId: "ws-1",
      workspacePath: "D:\\Repo\\Pamu",
      executionPath: "D:\\Repo\\Pamu",
      relativePath: "src/dirty.ts",
    });
    editorStore.getState().enterEditMode("ws-1::main", "src/dirty.ts");
    editorStore
      .getState()
      .updateDraftContent("ws-1::main", "src/dirty.ts", "unsaved draft");

    expect(
      collectDirtyPathsForExecutionRoot("d:/repo/pamu/", editorStore),
    ).toEqual(["src/dirty.ts"]);
    expect(
      collectDirtyPathsForExecutionRoot("d:/other/repo", editorStore),
    ).toEqual([]);
  });

  test("reloads clean tabs, marks deleted clean tabs missing, preserves unchecked dirty tabs, resets overwritten unsaved tabs with host sync, and refreshes Git + file tree", async () => {
    const disk = new Map<string, WorkspaceFilePreview | "deleted">([
      ["src/clean.ts", makeTextPreview("src/clean.ts", "v-after", "rev-2")],
      ["src/deleted.ts", makeTextPreview("src/deleted.ts", "created", "rev-3")],
      [
        "src/keep-dirty.ts",
        makeTextPreview("src/keep-dirty.ts", "base-keep", "rev-4"),
      ],
      [
        "src/overwrite-dirty.ts",
        makeTextPreview("src/overwrite-dirty.ts", "base-over", "rev-5"),
      ],
    ]);

    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) => {
        const entry = disk.get(relativePath);
        if (!entry || entry === "deleted") {
          throw new CommandFailure({
            code: "workspace_entry_not_found",
            errorId: "ERR-NF",
            message: "not found",
          });
        }
        return entry;
      },
      writeWorkspaceFile: async () => {
        throw new Error("unused");
      },
    });

    const rootParams = {
      workspaceId: "ws-1",
      workspacePath: "/repo/pamu",
      executionPath: "/repo/pamu",
    };
    for (const relPath of disk.keys()) {
      await editorStore
        .getState()
        .openFileTab({ ...rootParams, relativePath: relPath });
    }
    const rootKey = "ws-1::main";
    editorStore.getState().enterEditMode(rootKey, "src/keep-dirty.ts");
    editorStore
      .getState()
      .updateDraftContent(rootKey, "src/keep-dirty.ts", "my preserved draft");
    editorStore.getState().enterEditMode(rootKey, "src/overwrite-dirty.ts");
    editorStore
      .getState()
      .updateDraftContent(
        rootKey,
        "src/overwrite-dirty.ts",
        "discarded unsaved draft",
      );

    // Simulate backend checkpoint restore mutating disk files.
    disk.set(
      "src/clean.ts",
      makeTextPreview("src/clean.ts", "v-before", "rev-1"),
    );
    disk.set("src/deleted.ts", "deleted");
    disk.set(
      "src/overwrite-dirty.ts",
      makeTextPreview("src/overwrite-dirty.ts", "restored-before", "rev-0"),
    );

    let gitStatusCalls = 0;
    const gitStore = createWorkspaceGitStore({
      getGitStatus: async (workspaceId) => {
        gitStatusCalls += 1;
        return makeGitSnapshot(
          workspaceId,
          "/repo/pamu",
          gitStatusCalls === 1 ? ["src/clean.ts"] : [],
        );
      },
      getGitDiff: async () => ({
        path: "src/clean.ts",
        scope: "unstaged",
        patch: "",
        oldContent: null,
        newContent: null,
        isBinary: false,
        truncated: false,
        byteLength: 0,
        limitBytes: 8 * 1024 * 1024,
      }),
      stageGitFiles: async () => makeGitSnapshot("ws-1", "/repo/pamu", []),
      unstageGitFiles: async () => makeGitSnapshot("ws-1", "/repo/pamu", []),
    });
    await gitStore.getState().bindExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey,
      executionRootKey: "/repo/pamu",
    });
    expect(gitStore.getState().status?.unstaged.length).toBe(1);

    const syncedUnsavedCalls: UnsavedFileBufferSummary[][] = [];
    const notifiedTreeDirs: Array<{
      executionRoot: string;
      rootKey: string | null;
      dirs: string[];
    }> = [];

    await syncWorkbenchAfterCheckpointMutation({
      executionRoot: "/repo/pamu",
      affectedPaths: [
        "src/clean.ts",
        "src/deleted.ts",
        "src/overwrite-dirty.ts",
        "README.md",
      ],
      overwrittenUnsavedPaths: ["src/overwrite-dirty.ts"],
      editorStore,
      gitStore,
      syncUnsavedFn: async (files) => {
        syncedUnsavedCalls.push(files);
      },
      notifyFileTreeDirsFn: (params) => {
        notifiedTreeDirs.push({
          executionRoot: params.executionRoot,
          rootKey: params.rootKey,
          dirs: [...params.relativeDirs],
        });
      },
    });

    const tabs = editorStore.getState().byRoot[rootKey]?.tabs ?? [];
    const byPath = new Map(tabs.map((tab) => [tab.relativePath, tab]));

    // Clean tab reloaded silently to restored disk content.
    const cleanTab = byPath.get("src/clean.ts");
    expect(cleanTab?.dirty).toBe(false);
    expect(cleanTab?.baseContent).toBe("v-before");
    expect(cleanTab?.baseRevision).toBe("rev-1");

    // Deleted clean tab transitioned to clean missing-on-disk state.
    const deletedTab = byPath.get("src/deleted.ts");
    expect(deletedTab?.dirty).toBe(false);
    expect(deletedTab?.editState.kind).toBe("missing");
    if (deletedTab?.editState.kind === "missing") {
      expect(deletedTab.editState.pathChange.reason).toBe("deleted");
    }

    // Unchecked dirty tab remained untouched in memory.
    const keepDirtyTab = byPath.get("src/keep-dirty.ts");
    expect(keepDirtyTab?.dirty).toBe(true);
    expect(keepDirtyTab?.draftContent).toBe("my preserved draft");
    expect(keepDirtyTab?.editState.kind).toBe("dirty");

    // Explicitly overwritten unsaved tab reloaded clean disk content and reset CodeMirror nonce.
    const overwrittenTab = byPath.get("src/overwrite-dirty.ts");
    expect(overwrittenTab?.dirty).toBe(false);
    expect(overwrittenTab?.baseContent).toBe("restored-before");
    expect(overwrittenTab?.baseRevision).toBe("rev-0");
    expect(overwrittenTab?.editorResetNonce).toBeGreaterThan(0);

    // Host unsaved summaries were immediately resynced with only the preserved dirty tab remaining.
    expect(syncedUnsavedCalls.length).toBe(1);
    expect(syncedUnsavedCalls[0]?.map((entry) => entry.relativePath)).toEqual([
      "src/keep-dirty.ts",
    ]);

    // Git store refreshed immediately and invalidated its cache.
    expect(gitStatusCalls).toBe(2);
    expect(gitStore.getState().status?.unstaged.length).toBe(0);

    // File tree received deduplicated affected parent directories including root `""`.
    expect(notifiedTreeDirs).toEqual([
      {
        executionRoot: "/repo/pamu",
        rootKey,
        dirs: ["", "src"],
      },
    ]);
  });

  test("does not refresh workspaceGitStore when bound to a different execution root", async () => {
    let gitStatusCalls = 0;
    const gitStore = createWorkspaceGitStore({
      getGitStatus: async (workspaceId) => {
        gitStatusCalls += 1;
        return makeGitSnapshot(workspaceId, "/repo/other", []);
      },
      getGitDiff: async () => {
        throw new Error("unused");
      },
      stageGitFiles: async () => makeGitSnapshot("ws-2", "/repo/other", []),
      unstageGitFiles: async () => makeGitSnapshot("ws-2", "/repo/other", []),
    });
    await gitStore.getState().bindExecutionRoot({
      workspaceId: "ws-2",
      worktreePath: null,
      rootKey: "ws-2::main",
      executionRootKey: "/repo/other",
    });
    expect(gitStatusCalls).toBe(1);

    await syncWorkbenchAfterCheckpointMutation({
      executionRoot: "/repo/pamu",
      affectedPaths: ["src/a.ts"],
      editorStore: createWorkspaceFileEditorStore(),
      gitStore,
      syncUnsavedFn: async () => {},
      notifyFileTreeDirsFn: () => {},
    });

    expect(gitStatusCalls).toBe(1);
  });
});
