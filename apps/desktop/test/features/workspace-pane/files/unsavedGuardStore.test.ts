/**
 * TDD tests for `unsavedGuardStore`:
 * - Closing a clean tab immediately vs intercepting a dirty tab (Save & close / Discard & close / Cancel)
 * - Switching workspaces with dirty buffers (Save all & continue / Discard & continue / Cancel)
 * - Same-workspace thread switching remains uninterrupted with all tabs & unsaved buffers preserved
 * - Removing a workspace with dirty buffers (Save all & continue / Discard & continue / Cancel)
 * - Safe abort on CAS conflict, path_changed, or write error: aborts navigation/close, opens Files pane, and focuses offending tab
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type UnsavedFileBufferSummary,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceFilePreview,
  type WorkspaceFileWriteResult,
} from "@pamu/contracts";
import { createWorkspaceFileEditorStore } from "@/features/workspace-pane/file-editor/fileEditorStore";
import { createUnsavedGuardStore } from "@/features/workspace-pane/unsaved-guard/unsavedGuardStore";
import { selectRelocatedWorkspace } from "@/features/workspaces/useWorkspaces";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { useLayoutStore, useNavigationStore, useNoticeStore } from "@/state";

// Builds a deterministic editable text file preview for guard tests.
function makeTextPreview(
  relativePath: string,
  content: string,
): Extract<WorkspaceFilePreview, { kind: "text" }> {
  return {
    kind: "text",
    relativePath,
    content,
    byteLength: new TextEncoder().encode(content).byteLength,
    lineCount: content.split(/\r?\n/).length,
    truncated: false,
    limitBytes: WORKSPACE_PREVIEW_MAX_BYTES,
    extension: relativePath.split(".").pop() ?? null,
    revision: `rev-${relativePath}`,
    modifiedUnixMs: 1_700_000_000_000,
    hasUtf8Bom: false,
    lineEnding: "lf",
  };
}

// Helper opening a file tab, entering edit mode, and making it dirty.
async function seedDirtyFile(
  editorStore: ReturnType<typeof createWorkspaceFileEditorStore>,
  workspaceId: string,
  workspaceName: string,
  relativePath: string,
  draftContent: string,
): Promise<string> {
  const rootKey = buildExecutionRootKey(workspaceId, null);
  await editorStore.getState().openFileTab({
    workspaceId,
    workspaceName,
    workspacePath: `/repo/${workspaceId}`,
    relativePath,
  });
  editorStore.getState().enterEditMode(rootKey, relativePath);
  editorStore
    .getState()
    .updateDraftContent(rootKey, relativePath, draftContent);
  return rootKey;
}

afterEach(() => {
  useNavigationStore.setState({
    activeView: "home",
    activeWorkspaceId: null,
    activeThreadId: null,
  });
  useLayoutStore.setState({
    sidePaneOpen: false,
    sidePaneTab: "files",
  });
  useNoticeStore.getState().reset();
});

describe("unsavedGuardStore — close dirty tab", () => {
  test("closes clean tab immediately without opening a confirmation prompt", async () => {
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "clean\n"),
      writeWorkspaceFile: async () => {
        throw new Error("should not write");
      },
    });
    const guardStore = createUnsavedGuardStore({
      editorStore,
      syncUnsavedFn: async () => {},
    });

    const root1 = buildExecutionRootKey("ws-1", null);
    await editorStore.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Alpha",
      workspacePath: "/repo/alpha",
      relativePath: "src/clean.ts",
    });

    const proceededImmediately = guardStore
      .getState()
      .requestCloseTab(root1, "src/clean.ts");
    expect(proceededImmediately).toBe(true);
    expect(guardStore.getState().prompt).toBeNull();
    expect(editorStore.getState().byRoot[root1]?.tabs).toHaveLength(0);
  });

  test("intercepts dirty tab close and supports Cancel, Save & close, and Discard & close", async () => {
    const writtenPaths: string[] = [];
    const syncedHistory: UnsavedFileBufferSummary[][] = [];
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "base\n"),
      writeWorkspaceFile: async (request) => {
        writtenPaths.push(request.relativePath);
        return {
          kind: "saved",
          relativePath: request.relativePath,
          revision: "rev-saved",
          byteLength: new TextEncoder().encode(request.content).byteLength,
          modifiedUnixMs: 1_700_000_001_000,
          hasUtf8Bom: request.hasUtf8Bom,
          lineEnding: request.lineEnding,
        };
      },
    });
    const guardStore = createUnsavedGuardStore({
      editorStore,
      syncUnsavedFn: async (files) => {
        syncedHistory.push(files);
      },
    });

    const root1 = await seedDirtyFile(
      editorStore,
      "ws-1",
      "Alpha",
      "src/a.ts",
      "edited a\n",
    );
    await seedDirtyFile(editorStore, "ws-1", "Alpha", "src/b.ts", "edited b\n");

    // 1. Cancel path keeps tab open and dirty.
    expect(guardStore.getState().requestCloseTab(root1, "src/a.ts")).toBe(
      false,
    );
    expect(guardStore.getState().prompt?.kind).toBe("close_tab");
    guardStore.getState().cancel();
    expect(guardStore.getState().prompt).toBeNull();
    expect(editorStore.getState().getDirtyPathsForRoot(root1)).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);

    // 2. Save & close writes file, closes tab, and leaves other dirty tab untouched.
    expect(guardStore.getState().requestCloseTab(root1, "src/a.ts")).toBe(
      false,
    );
    const saveOutcome = await guardStore.getState().saveAndContinue();
    expect(saveOutcome).toEqual({ status: "completed" });
    expect(writtenPaths).toEqual(["src/a.ts"]);
    expect(
      editorStore.getState().byRoot[root1]?.tabs.map((t) => t.relativePath),
    ).toEqual(["src/b.ts"]);
    expect(
      syncedHistory[syncedHistory.length - 1]?.map((f) => f.relativePath),
    ).toEqual(["src/b.ts"]);

    // 3. Discard & close closes dirty tab without writing to disk.
    expect(guardStore.getState().requestCloseTab(root1, "src/b.ts")).toBe(
      false,
    );
    const discardOutcome = await guardStore.getState().discardAndContinue();
    expect(discardOutcome).toEqual({ status: "completed" });
    expect(writtenPaths).toEqual(["src/a.ts"]);
    expect(editorStore.getState().byRoot[root1]?.tabs).toHaveLength(0);
    expect(syncedHistory[syncedHistory.length - 1]).toEqual([]);
  });
});

describe("unsavedGuardStore — workspace switch, thread switch, and workspace removal", () => {
  test("does NOT prompt on same-workspace thread switch and preserves all tabs and unsaved buffers", async () => {
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "init\n"),
      writeWorkspaceFile: async () => {
        throw new Error("should not write");
      },
    });
    const guardStore = createUnsavedGuardStore({
      editorStore,
      syncUnsavedFn: async () => {},
    });

    useNavigationStore.getState().selectThread("thread-1", "ws-1");
    const root1 = await seedDirtyFile(
      editorStore,
      "ws-1",
      "Alpha",
      "src/keep.ts",
      "in-progress\n",
    );

    let switched = false;
    const immediate = guardStore.getState().requestWorkspaceSwitch({
      fromWorkspaceId: "ws-1",
      toWorkspaceId: "ws-1",
      onProceed: () => {
        useNavigationStore.getState().selectThread("thread-2", "ws-1");
        switched = true;
      },
    });

    expect(immediate).toBe(true);
    expect(switched).toBe(true);
    expect(guardStore.getState().prompt).toBeNull();
    expect(useNavigationStore.getState().activeThreadId).toBe("thread-2");
    expect(editorStore.getState().byRoot[root1]?.tabs[0]?.draftContent).toBe(
      "in-progress\n",
    );
    expect(editorStore.getState().byRoot[root1]?.tabs[0]?.dirty).toBe(true);
  });

  test("intercepts cross-workspace switch and covers Cancel, Save all & continue, and Discard & continue", async () => {
    const written: string[] = [];
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "base\n"),
      writeWorkspaceFile: async (request) => {
        written.push(request.relativePath);
        return {
          kind: "saved",
          relativePath: request.relativePath,
          revision: "rev-2",
          byteLength: new TextEncoder().encode(request.content).byteLength,
          modifiedUnixMs: 1_700_000_002_000,
          hasUtf8Bom: false,
          lineEnding: "lf",
        };
      },
    });
    const guardStore = createUnsavedGuardStore({
      editorStore,
      syncUnsavedFn: async () => {},
    });

    useNavigationStore.getState().selectWorkspace("ws-1");
    const root1 = await seedDirtyFile(
      editorStore,
      "ws-1",
      "Alpha",
      "src/one.ts",
      "one-edit\n",
    );
    await seedDirtyFile(
      editorStore,
      "ws-1",
      "Alpha",
      "src/two.ts",
      "two-edit\n",
    );

    let activeTarget = "ws-1";
    const switchToWs2 = () => {
      activeTarget = "ws-2";
      useNavigationStore.getState().selectWorkspace("ws-2");
    };

    // 1. Cancel aborts switch and keeps ws-1 dirty.
    expect(
      guardStore.getState().requestWorkspaceSwitch({
        fromWorkspaceId: "ws-1",
        toWorkspaceId: "ws-2",
        onProceed: switchToWs2,
      }),
    ).toBe(false);
    const prompt = guardStore.getState().prompt;
    expect(prompt?.kind).toBe("switch_workspace");
    if (prompt?.kind === "switch_workspace") {
      expect(prompt.files.map((f) => f.relativePath)).toEqual([
        "src/one.ts",
        "src/two.ts",
      ]);
    }
    guardStore.getState().cancel();
    expect(activeTarget).toBe("ws-1");
    expect(editorStore.getState().getDirtyPathsForRoot(root1)).toHaveLength(2);

    // 2. Save all & continue saves both files then switches to ws-2.
    expect(
      guardStore.getState().requestWorkspaceSwitch({
        fromWorkspaceId: "ws-1",
        toWorkspaceId: "ws-2",
        onProceed: switchToWs2,
      }),
    ).toBe(false);
    const saveResult = await guardStore.getState().saveAndContinue();
    expect(saveResult).toEqual({ status: "completed" });
    expect(written).toEqual(["src/one.ts", "src/two.ts"]);
    expect(activeTarget).toBe("ws-2");
    expect(editorStore.getState().getDirtyPathsForRoot(root1)).toEqual([]);

    // 3. Dirty ws-2 and test Discard & continue back to ws-1.
    const root2 = await seedDirtyFile(
      editorStore,
      "ws-2",
      "Beta",
      "src/beta.ts",
      "beta-edit\n",
    );
    expect(
      guardStore.getState().requestWorkspaceSwitch({
        fromWorkspaceId: "ws-2",
        toWorkspaceId: "ws-1",
        onProceed: () => {
          activeTarget = "ws-1";
          useNavigationStore.getState().selectWorkspace("ws-1");
        },
      }),
    ).toBe(false);
    const discardResult = await guardStore.getState().discardAndContinue();
    expect(discardResult).toEqual({ status: "completed" });
    expect(activeTarget).toBe("ws-1");
    expect(editorStore.getState().getDirtyPathsForRoot(root2)).toEqual([]);
    expect(written).toEqual(["src/one.ts", "src/two.ts"]);
  });

  test("intercepts removing a workspace with dirty buffers across Cancel, Save all & continue, and Discard & continue", async () => {
    const written: string[] = [];
    const removedIds: string[] = [];
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "orig\n"),
      writeWorkspaceFile: async (request) => {
        written.push(`${request.workspaceId}:${request.relativePath}`);
        return {
          kind: "saved",
          relativePath: request.relativePath,
          revision: "rev-saved",
          byteLength: new TextEncoder().encode(request.content).byteLength,
          modifiedUnixMs: 1_700_000_003_000,
          hasUtf8Bom: false,
          lineEnding: "lf",
        };
      },
    });
    const guardStore = createUnsavedGuardStore({
      editorStore,
      syncUnsavedFn: async () => {},
    });

    const rootA = await seedDirtyFile(
      editorStore,
      "ws-a",
      "A",
      "a.ts",
      "edited-a\n",
    );
    const rootB = await seedDirtyFile(
      editorStore,
      "ws-b",
      "B",
      "b.ts",
      "edited-b\n",
    );

    // Cancel keeps workspace intact.
    expect(
      guardStore.getState().requestRemoveWorkspace({
        workspaceId: "ws-a",
        onProceed: () => {
          removedIds.push("ws-a");
        },
      }),
    ).toBe(false);
    expect(guardStore.getState().prompt?.kind).toBe("remove_workspace");
    guardStore.getState().cancel();
    expect(removedIds).toEqual([]);

    // Save all & continue saves ws-a, closes ws-a tabs, and removes ws-a.
    expect(
      guardStore.getState().requestRemoveWorkspace({
        workspaceId: "ws-a",
        onProceed: () => {
          removedIds.push("ws-a");
        },
      }),
    ).toBe(false);
    expect(await guardStore.getState().saveAndContinue()).toEqual({
      status: "completed",
    });
    expect(written).toEqual(["ws-a:a.ts"]);
    expect(removedIds).toEqual(["ws-a"]);
    expect(editorStore.getState().byRoot[rootA]).toBeUndefined();

    // Discard & continue discards ws-b without writing, closes tabs, and removes ws-b.
    expect(
      guardStore.getState().requestRemoveWorkspace({
        workspaceId: "ws-b",
        onProceed: () => {
          removedIds.push("ws-b");
        },
      }),
    ).toBe(false);
    expect(await guardStore.getState().discardAndContinue()).toEqual({
      status: "completed",
    });
    expect(written).toEqual(["ws-a:a.ts"]);
    expect(removedIds).toEqual(["ws-a", "ws-b"]);
    expect(editorStore.getState().byRoot[rootB]).toBeUndefined();
  });

  test("aborts workspace switch immediately on CAS conflict or write error, opens Files pane, and jumps to offending tab", async () => {
    let mode: "conflict" | "error" = "conflict";
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "base\n"),
      writeWorkspaceFile: async (
        request,
      ): Promise<WorkspaceFileWriteResult> => {
        if (request.relativePath === "src/bad.ts") {
          if (mode === "conflict") {
            return {
              kind: "conflict",
              relativePath: request.relativePath,
              currentRevision: "rev-disk",
              currentByteLength: 8,
              currentModifiedUnixMs: 1_700_000_009_000,
              diskContent: {
                kind: "text",
                content: "external\n",
                hasUtf8Bom: false,
                lineEnding: "lf",
              },
            };
          }
          throw new Error("Permission denied");
        }
        return {
          kind: "saved",
          relativePath: request.relativePath,
          revision: "rev-ok",
          byteLength: new TextEncoder().encode(request.content).byteLength,
          modifiedUnixMs: 1_700_000_005_000,
          hasUtf8Bom: false,
          lineEnding: "lf",
        };
      },
    });
    const guardStore = createUnsavedGuardStore({
      editorStore,
      syncUnsavedFn: async () => {},
    });

    useNavigationStore.setState({
      activeView: "settings",
      activeWorkspaceId: "ws-1",
    });
    useLayoutStore.setState({
      sidePaneOpen: false,
      sidePaneTab: "changes",
    });
    const root1 = await seedDirtyFile(
      editorStore,
      "ws-1",
      "Alpha",
      "src/ok.ts",
      "ok-edit\n",
    );
    await seedDirtyFile(
      editorStore,
      "ws-1",
      "Alpha",
      "src/bad.ts",
      "bad-edit\n",
    );
    // Focus the first tab so we verify jumping specifically to src/bad.ts on failure.
    editorStore.getState().selectTab(root1, "src/ok.ts");

    let switched = false;
    guardStore.getState().requestWorkspaceSwitch({
      fromWorkspaceId: "ws-1",
      toWorkspaceId: "ws-2",
      onProceed: () => {
        switched = true;
      },
    });

    const conflictAbort = await guardStore.getState().saveAndContinue();
    expect(conflictAbort.status).toBe("aborted");
    if (conflictAbort.status === "aborted") {
      expect(conflictAbort.failedTab).toMatchObject({
        workspaceId: "ws-1",
        worktreePath: null,
        rootKey: root1,
        relativePath: "src/bad.ts",
      });
      expect(conflictAbort.outcome.kind).toBe("conflict");
    }
    expect(switched).toBe(false);
    expect(guardStore.getState().prompt).toBeNull();
    expect(useNavigationStore.getState().activeView).toBe("home");
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneTab).toBe("files");
    expect(editorStore.getState().byRoot[root1]?.activeTabPath).toBe(
      "src/bad.ts",
    );
    expect(useNoticeStore.getState().errorMessage).toContain("src/bad.ts");

    // Also test write error abort on tab close.
    mode = "error";
    useLayoutStore.setState({
      sidePaneOpen: false,
      sidePaneTab: "changes",
    });
    useNoticeStore.getState().dismissError();
    guardStore.getState().requestCloseTab(root1, "src/bad.ts");
    const errorAbort = await guardStore.getState().saveAndContinue();
    expect(errorAbort.status).toBe("aborted");
    if (errorAbort.status === "aborted") {
      expect(errorAbort.outcome.kind).toBe("error");
    }
    expect(
      editorStore
        .getState()
        .byRoot[root1]?.tabs.some((t) => t.relativePath === "src/bad.ts"),
    ).toBe(true);
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneTab).toBe("files");
    expect(
      editorStore
        .getState()
        .byRoot[root1]?.tabs.find((t) => t.relativePath === "src/bad.ts")
        ?.saveError,
    ).not.toBeNull();
  });

  test("relocating an inactive workspace routes through requestWorkspaceSwitch instead of bypassing unsaved guard", async () => {
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "base\n"),
      writeWorkspaceFile: async (request) => ({
        kind: "saved",
        relativePath: request.relativePath,
        revision: "rev-2",
        byteLength: new TextEncoder().encode(request.content).byteLength,
        modifiedUnixMs: 1_700_000_002_000,
        hasUtf8Bom: false,
        lineEnding: "lf",
      }),
    });
    const guardStore = createUnsavedGuardStore({
      editorStore,
      syncUnsavedFn: async () => {},
    });

    useNavigationStore.getState().selectWorkspace("ws-1");
    await seedDirtyFile(
      editorStore,
      "ws-1",
      "Alpha",
      "src/unsaved.ts",
      "dirty\n",
    );

    const selectedCalls: Array<string | null> = [];
    const selectStub = (id: string | null) => {
      selectedCalls.push(id);
      useNavigationStore.getState().selectWorkspace(id);
    };

    // Relocating the currently active workspace stays on ws-1 and proceeds immediately without prompting.
    expect(
      selectRelocatedWorkspace("ws-1", {
        fromWorkspaceId: "ws-1",
        selectWorkspace: selectStub,
        guardStore,
      }),
    ).toBe(true);
    expect(guardStore.getState().prompt).toBeNull();
    expect(selectedCalls).toEqual(["ws-1"]);

    // Relocating an inactive workspace (ws-2) while ws-1 is dirty MUST intercept via switch_workspace guard.
    expect(
      selectRelocatedWorkspace("ws-2", {
        fromWorkspaceId: "ws-1",
        selectWorkspace: selectStub,
        guardStore,
      }),
    ).toBe(false);
    expect(guardStore.getState().prompt?.kind).toBe("switch_workspace");
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-1");

    // Cancelling keeps ws-1 active; saving and continuing switches cleanly to ws-2.
    guardStore.getState().cancel();
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-1");

    expect(
      selectRelocatedWorkspace("ws-2", {
        fromWorkspaceId: "ws-1",
        selectWorkspace: selectStub,
        guardStore,
      }),
    ).toBe(false);
    const outcome = await guardStore.getState().saveAndContinue();
    expect(outcome).toEqual({ status: "completed" });
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-2");
    expect(selectedCalls).toEqual(["ws-1", "ws-2"]);
  });
});
