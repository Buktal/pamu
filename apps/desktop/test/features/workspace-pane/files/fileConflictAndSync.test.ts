/**
 * Behavior-driven unit tests for workspace file conflict & external sync:
 * - Silent clean-buffer disk reload (zero loading flicker, clean undo reset, >2 MiB downgrade)
 * - Concurrent Agent/external edit conflict preservation via both external recheck and CAS save
 * - Conflict resolution via Adopt Disk Version (text + binary/too_large) and Force Overwrite
 * - External delete / move / replaced-by-directory recovery (recreate to original path & discard)
 * - Multi-signal external sync (directory watcher for unexpanded subdirs, window focus, turn terminal)
 */
import { describe, expect, test } from "bun:test";
import {
  WORKSPACE_EDIT_MAX_BYTES,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceFilePreview,
  type WriteWorkspaceFileRequest,
} from "@pamu/contracts";
import { CommandFailure } from "@/agent/errors";
import {
  getCodeMirrorBuffer,
  setCodeMirrorBuffer,
} from "@/features/workspace-pane/file-editor/codeMirrorBufferRegistry";
import {
  createWorkspaceFileEditorStore,
  type WorkspaceFileEditorTransport,
} from "@/features/workspace-pane/file-editor/fileEditorStore";
import { createWorkspaceFileExternalSyncController } from "@/features/workspace-pane/unsaved-guard/fileExternalSync";
import { buildExecutionRootKey } from "@/lib/executionRoot";

function mainRootKey(workspaceId: string): string {
  return buildExecutionRootKey(workspaceId, null);
}

function mainExecRoot(workspaceId: string) {
  return {
    workspaceId,
    worktreePath: null,
    rootKey: mainRootKey(workspaceId),
    executionRootKey: `/repo/${workspaceId}`,
  };
}

function makeTextPreview(
  relativePath: string,
  content: string,
  overrides?: Partial<Extract<WorkspaceFilePreview, { kind: "text" }>>,
): Extract<WorkspaceFilePreview, { kind: "text" }> {
  const bytes = new TextEncoder().encode(content).byteLength;
  const ext = relativePath.includes(".")
    ? (relativePath.split(".").pop()?.toLowerCase() ?? null)
    : null;
  return {
    kind: "text",
    relativePath,
    content,
    byteLength: bytes,
    lineCount: content.split(/\r?\n/).length,
    truncated: false,
    limitBytes: WORKSPACE_PREVIEW_MAX_BYTES,
    extension: ext,
    revision: `rev-${relativePath}-${bytes}`,
    modifiedUnixMs: 1_700_000_000_000,
    hasUtf8Bom: false,
    lineEnding: "lf",
    ...overrides,
  };
}

describe("fileEditorStore — silent reload, concurrent conflict, and path-change recovery", () => {
  test("silently reloads clean preview and clean edit buffers without loading flicker or undo pollution", async () => {
    const disk = new Map<string, WorkspaceFilePreview>([
      [
        "src/clean-preview.ts",
        makeTextPreview("src/clean-preview.ts", "const a = 1;\n", {
          revision: "rev-1",
        }),
      ],
      [
        "src/clean-edit.ts",
        makeTextPreview("src/clean-edit.ts", "const b = 1;\n", {
          revision: "rev-b1",
        }),
      ],
    ]);

    const transport: WorkspaceFileEditorTransport = {
      readWorkspaceFilePreview: async ({ relativePath }) => {
        const hit = disk.get(relativePath);
        if (!hit) {
          throw new CommandFailure({
            code: "workspace_entry_not_found",
            message: "找不到指定的工作区文件或目录",
          });
        }
        return { ...hit };
      },
      writeWorkspaceFile: async () => {
        throw new Error("unexpected write");
      },
    };

    const root1 = mainRootKey("ws-1");
    const store = createWorkspaceFileEditorStore(transport);
    await store.getState().openFileTab({
      workspaceId: "ws-1",
      relativePath: "src/clean-preview.ts",
    });
    await store.getState().openFileTab({
      workspaceId: "ws-1",
      relativePath: "src/clean-edit.ts",
    });
    expect(store.getState().enterEditMode(root1, "src/clean-edit.ts").ok).toBe(
      true,
    );
    setCodeMirrorBuffer(root1, "src/clean-edit.ts", {
      state: { fake: "stale-undo-state" },
      scroll: null,
      resetNonce: 0,
    });

    const observedLoading: boolean[] = [];
    const unsubscribe = store.subscribe((state) => {
      for (const tab of state.byRoot[root1]?.tabs ?? []) {
        observedLoading.push(tab.loading);
      }
    });

    // Unchanged disk revision must not bump editorResetNonce or clear buffer.
    await store.getState().recheckExecutionRootTabsFromDisk(root1);
    expect(observedLoading.every((flag) => flag === false)).toBe(true);
    expect(
      store
        .getState()
        .byRoot[root1]?.tabs.find((t) => t.relativePath === "src/clean-edit.ts")
        ?.editorResetNonce,
    ).toBe(0);
    expect(getCodeMirrorBuffer(root1, "src/clean-edit.ts")).toBeDefined();

    // Update both files on disk and silently recheck.
    disk.set(
      "src/clean-preview.ts",
      makeTextPreview("src/clean-preview.ts", "const a = 2;\n", {
        revision: "rev-2",
      }),
    );
    disk.set(
      "src/clean-edit.ts",
      makeTextPreview("src/clean-edit.ts", "const b = 2;\n", {
        revision: "rev-b2",
      }),
    );

    await store.getState().recheckExecutionRootTabsFromDisk(root1);
    unsubscribe();

    // Never flashed loading during silent reload.
    expect(observedLoading.every((flag) => flag === false)).toBe(true);

    const previewTab = store
      .getState()
      .byRoot[root1]?.tabs.find(
        (t) => t.relativePath === "src/clean-preview.ts",
      );
    expect(previewTab?.baseContent).toBe("const a = 2;\n");
    expect(previewTab?.baseRevision).toBe("rev-2");
    expect(previewTab?.dirty).toBe(false);

    const editTab = store
      .getState()
      .byRoot[root1]?.tabs.find((t) => t.relativePath === "src/clean-edit.ts");
    expect(editTab?.mode).toBe("edit");
    expect(editTab?.draftContent).toBe("const b = 2;\n");
    expect(editTab?.baseRevision).toBe("rev-b2");
    expect(editTab?.dirty).toBe(false);
    expect(editTab?.editorResetNonce).toBe(1);
    expect(getCodeMirrorBuffer(root1, "src/clean-edit.ts")).toBeUndefined();

    // If a clean edit file grows beyond 2 MiB on disk, it cleanly downgrades to read-only preview.
    disk.set(
      "src/clean-edit.ts",
      makeTextPreview("src/clean-edit.ts", "oversized", {
        byteLength: WORKSPACE_EDIT_MAX_BYTES + 1,
        revision: "rev-b3",
      }),
    );
    await store.getState().recheckExecutionRootTabsFromDisk(root1);
    const downgraded = store
      .getState()
      .byRoot[root1]?.tabs.find((t) => t.relativePath === "src/clean-edit.ts");
    expect(downgraded?.mode).toBe("preview");
    expect(downgraded?.draftContent).toBeNull();
  });

  test("preserves both disk and local edits on external conflict and resolves via Adopt Disk or Force Overwrite", async () => {
    let diskPreview: WorkspaceFilePreview = makeTextPreview(
      "src/shared.ts",
      "export const v = 1;\n",
      { revision: "rev-1" },
    );
    const writeRequests: WriteWorkspaceFileRequest[] = [];

    const transport: WorkspaceFileEditorTransport = {
      readWorkspaceFilePreview: async () => ({ ...diskPreview }),
      writeWorkspaceFile: async (request) => {
        writeRequests.push({ ...request });
        const currentRev =
          diskPreview.kind === "text" ? (diskPreview.revision ?? "rev") : "bin";
        if (!request.force && request.expectedRevision !== currentRev) {
          return {
            kind: "conflict",
            relativePath: request.relativePath,
            currentRevision: currentRev,
            currentByteLength: diskPreview.byteLength,
            currentModifiedUnixMs:
              diskPreview.kind === "text" ? diskPreview.modifiedUnixMs : null,
            diskContent:
              diskPreview.kind === "text"
                ? {
                    kind: "text",
                    content: diskPreview.content,
                    hasUtf8Bom: diskPreview.hasUtf8Bom,
                    lineEnding: diskPreview.lineEnding,
                  }
                : { kind: "binary" },
          };
        }
        const nextRev = `rev-forced-${writeRequests.length}`;
        diskPreview = makeTextPreview(request.relativePath, request.content, {
          revision: nextRev,
          hasUtf8Bom: request.hasUtf8Bom,
          lineEnding: request.lineEnding,
        });
        return {
          kind: "saved",
          relativePath: request.relativePath,
          revision: nextRev,
          byteLength: new TextEncoder().encode(request.content).byteLength,
          modifiedUnixMs: 1_700_000_005_000,
          hasUtf8Bom: request.hasUtf8Bom,
          lineEnding: request.lineEnding,
        };
      },
    };

    const rootKey = mainRootKey("ws-conflict");
    const store = createWorkspaceFileEditorStore(transport);
    await store.getState().openFileTab({
      workspaceId: "ws-conflict",
      relativePath: "src/shared.ts",
    });
    store.getState().enterEditMode(rootKey, "src/shared.ts");
    store
      .getState()
      .updateDraftContent(rootKey, "src/shared.ts", "export const v = 100;\n");

    // Path 1: External/Agent edit detected via silent recheck while user is editing.
    diskPreview = makeTextPreview("src/shared.ts", "export const v = 2;\n", {
      revision: "rev-agent-2",
    });
    await store.getState().recheckExecutionRootTabsFromDisk(rootKey);

    const afterRecheck = store.getState().byRoot[rootKey]?.tabs[0];
    expect(afterRecheck?.dirty).toBe(true);
    expect(afterRecheck?.draftContent).toBe("export const v = 100;\n");
    expect(afterRecheck?.conflict?.currentRevision).toBe("rev-agent-2");
    expect(afterRecheck?.conflict?.diskContent).toEqual({
      kind: "text",
      content: "export const v = 2;\n",
      hasUtf8Bom: false,
      lineEnding: "lf",
    });

    // Resolution A: Adopt disk version discards local edits and adopts rev-agent-2.
    await store.getState().resolveConflictWithDisk(rootKey, "src/shared.ts");
    const afterAdopt = store.getState().byRoot[rootKey]?.tabs[0];
    expect(afterAdopt?.dirty).toBe(false);
    expect(afterAdopt?.conflict).toBeNull();
    expect(afterAdopt?.baseRevision).toBe("rev-agent-2");
    expect(afterAdopt?.baseContent).toBe("export const v = 2;\n");
    expect(afterAdopt?.draftContent).toBe("export const v = 2;\n");

    // Path 2: Edit again, then Agent updates disk right before explicit Save (CAS conflict).
    store
      .getState()
      .updateDraftContent(rootKey, "src/shared.ts", "export const v = 300;\n");
    diskPreview = makeTextPreview("src/shared.ts", "export const v = 3;\n", {
      revision: "rev-agent-3",
    });

    const saveAttempt = await store
      .getState()
      .saveTab(rootKey, "src/shared.ts");
    expect(saveAttempt.kind).toBe("conflict");
    const afterCas = store.getState().byRoot[rootKey]?.tabs[0];
    expect(afterCas?.dirty).toBe(true);
    expect(afterCas?.draftContent).toBe("export const v = 300;\n");
    expect(afterCas?.conflict?.currentRevision).toBe("rev-agent-3");
    expect(afterCas?.conflict?.diskContent).toEqual({
      kind: "text",
      content: "export const v = 3;\n",
      hasUtf8Bom: false,
      lineEnding: "lf",
    });

    // Resolution B: Overwrite disk with my edits sends force: true and settles cleanly.
    const forced = await store
      .getState()
      .overwriteConflictWithDraft(rootKey, "src/shared.ts");
    expect(forced.kind).toBe("saved");
    const lastWriteRequest = writeRequests[writeRequests.length - 1];
    expect(lastWriteRequest?.force).toBe(true);
    expect(lastWriteRequest?.content).toBe("export const v = 300;\n");

    const afterForce = store.getState().byRoot[rootKey]?.tabs[0];
    expect(afterForce?.dirty).toBe(false);
    expect(afterForce?.conflict).toBeNull();
    expect(afterForce?.baseContent).toBe("export const v = 300;\n");
  });

  test("handles conflict when disk file becomes binary and allows adopting the binary read-only preview", async () => {
    let diskPreview: WorkspaceFilePreview = makeTextPreview(
      "assets/data.txt",
      "hello\n",
      { revision: "rev-txt" },
    );
    const transport: WorkspaceFileEditorTransport = {
      readWorkspaceFilePreview: async () => ({ ...diskPreview }),
      writeWorkspaceFile: async () => {
        throw new Error("unexpected write");
      },
    };

    const rootKey = mainRootKey("ws-bin");
    const store = createWorkspaceFileEditorStore(transport);
    await store.getState().openFileTab({
      workspaceId: "ws-bin",
      relativePath: "assets/data.txt",
    });
    store.getState().enterEditMode(rootKey, "assets/data.txt");
    store
      .getState()
      .updateDraftContent(rootKey, "assets/data.txt", "hello edited\n");

    diskPreview = {
      kind: "binary",
      relativePath: "assets/data.txt",
      byteLength: 256,
      extension: "txt",
      mimeType: "application/octet-stream",
    };

    await store.getState().recheckExecutionRootTabsFromDisk(rootKey);
    const conflicted = store.getState().byRoot[rootKey]?.tabs[0];
    expect(conflicted?.dirty).toBe(true);
    expect(conflicted?.draftContent).toBe("hello edited\n");
    expect(conflicted?.conflict?.diskContent).toEqual({ kind: "binary" });

    await store.getState().resolveConflictWithDisk(rootKey, "assets/data.txt");
    const adopted = store.getState().byRoot[rootKey]?.tabs[0];
    expect(adopted?.dirty).toBe(false);
    expect(adopted?.conflict).toBeNull();
    expect(adopted?.mode).toBe("preview");
    expect(adopted?.preview?.kind).toBe("binary");
  });

  test("handles external deletion and directory replacement for clean and dirty tabs with recreate and discard flows", async () => {
    let diskState: "present" | "deleted" | "directory" = "present";
    let diskContent = "initial\n";
    let diskRev = "rev-1";
    const writeRequests: WriteWorkspaceFileRequest[] = [];

    const transport: WorkspaceFileEditorTransport = {
      readWorkspaceFilePreview: async ({ relativePath }) => {
        if (diskState === "deleted") {
          throw new CommandFailure({
            code: "workspace_entry_not_found",
            message: "找不到指定的工作区文件或目录",
          });
        }
        if (diskState === "directory") {
          throw new CommandFailure({
            code: "workspace_path_not_file",
            message: "目标路径不是文件",
          });
        }
        return makeTextPreview(relativePath, diskContent, {
          revision: diskRev,
        });
      },
      writeWorkspaceFile: async (request) => {
        writeRequests.push({ ...request });
        if (diskState === "directory") {
          return {
            kind: "path_changed",
            relativePath: request.relativePath,
            reason: "replaced_by_directory",
          };
        }
        if (diskState === "deleted" && !request.allowCreateIfMissing) {
          return {
            kind: "path_changed",
            relativePath: request.relativePath,
            reason: "deleted",
          };
        }
        diskState = "present";
        diskContent = request.content;
        diskRev = `rev-recreated-${writeRequests.length}`;
        return {
          kind: "saved",
          relativePath: request.relativePath,
          revision: diskRev,
          byteLength: new TextEncoder().encode(request.content).byteLength,
          modifiedUnixMs: 1_700_000_010_000,
          hasUtf8Bom: request.hasUtf8Bom,
          lineEnding: request.lineEnding,
        };
      },
    };

    const rootKey = mainRootKey("ws-path");
    const store = createWorkspaceFileEditorStore(transport);
    await store.getState().openFileTab({
      workspaceId: "ws-path",
      relativePath: "src/clean.ts",
    });
    await store.getState().openFileTab({
      workspaceId: "ws-path",
      relativePath: "src/dirty.ts",
    });
    store.getState().enterEditMode(rootKey, "src/dirty.ts");
    store
      .getState()
      .updateDraftContent(rootKey, "src/dirty.ts", "unsaved buffer\n");

    // External delete/move detected via recheck.
    diskState = "deleted";
    await store.getState().recheckExecutionRootTabsFromDisk(rootKey);

    const cleanTab = store
      .getState()
      .byRoot[rootKey]?.tabs.find((t) => t.relativePath === "src/clean.ts");
    expect(cleanTab?.missingOnDisk?.reason).toBe("deleted");
    expect(cleanTab?.mode).toBe("preview");

    const dirtyTab = store
      .getState()
      .byRoot[rootKey]?.tabs.find((t) => t.relativePath === "src/dirty.ts");
    expect(dirtyTab?.dirty).toBe(true);
    expect(dirtyTab?.draftContent).toBe("unsaved buffer\n");
    expect(dirtyTab?.missingOnDisk?.reason).toBe("deleted");

    // Recreate file at original path (`allowCreateIfMissing: true`) restores clean state.
    const recreated = await store
      .getState()
      .recreateMissingFileFromDraft(rootKey, "src/dirty.ts");
    expect(recreated.kind).toBe("saved");
    expect(writeRequests[writeRequests.length - 1]?.allowCreateIfMissing).toBe(
      true,
    );
    const afterRecreate = store
      .getState()
      .byRoot[rootKey]?.tabs.find((t) => t.relativePath === "src/dirty.ts");
    expect(afterRecreate?.dirty).toBe(false);
    expect(afterRecreate?.missingOnDisk).toBeNull();
    expect(afterRecreate?.baseContent).toBe("unsaved buffer\n");

    // Now edit again and replace original path with a directory.
    store
      .getState()
      .updateDraftContent(rootKey, "src/dirty.ts", "cannot overwrite dir\n");
    diskState = "directory";
    await store.getState().recheckExecutionRootTabsFromDisk(rootKey);

    const replacedTab = store
      .getState()
      .byRoot[rootKey]?.tabs.find((t) => t.relativePath === "src/dirty.ts");
    expect(replacedTab?.dirty).toBe(true);
    expect(replacedTab?.draftContent).toBe("cannot overwrite dir\n");
    expect(replacedTab?.missingOnDisk?.reason).toBe("replaced_by_directory");

    // Recreating over a directory is blocked at the store seam.
    const writesBefore = writeRequests.length;
    const blockedRecreate = await store
      .getState()
      .recreateMissingFileFromDraft(rootKey, "src/dirty.ts");
    expect(blockedRecreate.kind).toBe("noop");
    expect(writeRequests.length).toBe(writesBefore);

    // Discarding edits clears dirty state and returns to read-only path-changed prompt.
    store.getState().discardTabChanges(rootKey, "src/dirty.ts");
    const afterDiscard = store
      .getState()
      .byRoot[rootKey]?.tabs.find((t) => t.relativePath === "src/dirty.ts");
    expect(afterDiscard?.dirty).toBe(false);
    expect(afterDiscard?.draftContent).toBeNull();
    expect(afterDiscard?.mode).toBe("preview");
    expect(afterDiscard?.missingOnDisk?.reason).toBe("replaced_by_directory");
  });
});

describe("fileExternalSync — multi-signal recheck and unexpanded parent dir watching", () => {
  test("watches unexpanded parent directories of open/dirty tabs and triggers silent reload or conflict across watcher, focus, and turn-terminal signals", async () => {
    const disk = new Map<string, WorkspaceFilePreview>([
      [
        "deep/collapsed/clean.ts",
        makeTextPreview("deep/collapsed/clean.ts", "v1\n", {
          revision: "rev-c1",
        }),
      ],
      [
        "hidden/sub/dirty.ts",
        makeTextPreview("hidden/sub/dirty.ts", "orig\n", {
          revision: "rev-d1",
        }),
      ],
    ]);

    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) => {
        const hit = disk.get(relativePath);
        if (!hit) {
          throw new CommandFailure({
            code: "workspace_entry_not_found",
            message: "找不到指定的工作区文件或目录",
          });
        }
        return { ...hit };
      },
      writeWorkspaceFile: async () => {
        throw new Error("unexpected write");
      },
    });

    const syncRoot = mainExecRoot("ws-sync");
    const rootKey = syncRoot.rootKey;
    await store.getState().openFileTab({
      workspaceId: "ws-sync",
      relativePath: "deep/collapsed/clean.ts",
    });
    await store.getState().openFileTab({
      workspaceId: "ws-sync",
      relativePath: "hidden/sub/dirty.ts",
    });
    store.getState().enterEditMode(rootKey, "hidden/sub/dirty.ts");
    store
      .getState()
      .updateDraftContent(rootKey, "hidden/sub/dirty.ts", "my local edit\n");

    const watchedSnapshots: Array<{
      workspaceId: string | null;
      relativeDirs: string[];
    }> = [];
    const emitWatchEventRef: {
      current:
        | ((event: {
            workspaceId: string;
            worktreePath: string | null;
            executionRootKey: string;
            relativeDirs: string[];
          }) => void)
        | null;
    } = { current: null };
    const emitFocusRef: { current: (() => void) | null } = { current: null };
    const emitTurnTerminalRef: { current: (() => void) | null } = {
      current: null,
    };
    const loadingObserved: boolean[] = [];

    const unsubStore = store.subscribe((state) => {
      for (const tab of state.byRoot[rootKey]?.tabs ?? []) {
        loadingObserved.push(tab.loading);
      }
    });

    const controller = createWorkspaceFileExternalSyncController({
      executionRoot: syncRoot,
      editorStore: store,
      // Neither `deep/collapsed` nor `hidden/sub` is expanded in the tree!
      getExpandedDirs: () => new Set<string>(["src"]),
      watchDirectories: async (params) => {
        watchedSnapshots.push({
          workspaceId: params.workspaceId,
          relativeDirs: [...params.relativeDirs],
        });
      },
      subscribeDirectoriesChanged: async (listener) => {
        emitWatchEventRef.current = listener;
        return () => {
          emitWatchEventRef.current = null;
        };
      },
      subscribeWindowFocus: (listener) => {
        emitFocusRef.current = listener;
        return () => {
          emitFocusRef.current = null;
        };
      },
      subscribeTurnTerminal: (listener) => {
        emitTurnTerminalRef.current = listener;
        return () => {
          emitTurnTerminalRef.current = null;
        };
      },
    });

    await controller.start();

    // Parent dirs of both unexpanded open/dirty files MUST be included in watchWorkspaceDirectories.
    expect(watchedSnapshots[watchedSnapshots.length - 1]).toEqual({
      workspaceId: "ws-sync",
      relativeDirs: ["", "hidden/sub", "deep/collapsed", "src"],
    });

    // Signal 1: Directory watcher fires on unexpanded `deep/collapsed` -> clean file silently reloads with zero loading flash.
    disk.set(
      "deep/collapsed/clean.ts",
      makeTextPreview("deep/collapsed/clean.ts", "v2-watcher\n", {
        revision: "rev-c2",
      }),
    );
    emitWatchEventRef.current?.({
      workspaceId: "ws-sync",
      worktreePath: null,
      executionRootKey: "",
      relativeDirs: ["deep/collapsed"],
    });
    await controller.flushPendingRechecks();

    expect(
      store
        .getState()
        .byRoot[rootKey]?.tabs.find(
          (t) => t.relativePath === "deep/collapsed/clean.ts",
        )?.baseContent,
    ).toBe("v2-watcher\n");

    // Signal 2: Window focus fires -> clean file updates silently without loading flicker.
    disk.set(
      "deep/collapsed/clean.ts",
      makeTextPreview("deep/collapsed/clean.ts", "v3-focus\n", {
        revision: "rev-c3",
      }),
    );
    emitFocusRef.current?.();
    await controller.flushPendingRechecks();

    expect(
      store
        .getState()
        .byRoot[rootKey]?.tabs.find(
          (t) => t.relativePath === "deep/collapsed/clean.ts",
        )?.baseContent,
    ).toBe("v3-focus\n");

    // Signal 3: Turn terminal event fires -> clean file reloads AND dirty file in unexpanded dir flags conflict!
    disk.set(
      "deep/collapsed/clean.ts",
      makeTextPreview("deep/collapsed/clean.ts", "v4-turn\n", {
        revision: "rev-c4",
      }),
    );
    disk.set(
      "hidden/sub/dirty.ts",
      makeTextPreview("hidden/sub/dirty.ts", "agent edit\n", {
        revision: "rev-d-agent",
      }),
    );
    emitTurnTerminalRef.current?.();
    await controller.flushPendingRechecks();

    expect(
      store
        .getState()
        .byRoot[rootKey]?.tabs.find(
          (t) => t.relativePath === "deep/collapsed/clean.ts",
        )?.baseContent,
    ).toBe("v4-turn\n");

    const dirtyTab = store
      .getState()
      .byRoot[rootKey]?.tabs.find(
        (t) => t.relativePath === "hidden/sub/dirty.ts",
      );
    expect(dirtyTab?.dirty).toBe(true);
    expect(dirtyTab?.draftContent).toBe("my local edit\n");
    expect(dirtyTab?.conflict?.currentRevision).toBe("rev-d-agent");
    expect(loadingObserved.every((flag) => flag === false)).toBe(true);

    unsubStore();
    controller.dispose();
  });

  test("discardTabChanges on a conflicted dirty tab adopts latest disk content instead of stale pre-conflict baseline", async () => {
    let diskPreview: WorkspaceFilePreview = makeTextPreview(
      "src/conflicted.ts",
      "const version = 1;\n",
      { revision: "rev-1" },
    );
    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async () => ({ ...diskPreview }),
      writeWorkspaceFile: async () => {
        throw new Error("unexpected write");
      },
    });

    const rootKey = mainRootKey("ws-discard-conflict");
    await store.getState().openFileTab({
      workspaceId: "ws-discard-conflict",
      relativePath: "src/conflicted.ts",
    });
    store.getState().enterEditMode(rootKey, "src/conflicted.ts");
    store
      .getState()
      .updateDraftContent(
        rootKey,
        "src/conflicted.ts",
        "const version = 999;\n",
      );

    // Disk advances externally to version = 2, triggering a text conflict.
    diskPreview = makeTextPreview("src/conflicted.ts", "const version = 2;\n", {
      revision: "rev-2",
    });
    await store.getState().recheckExecutionRootTabsFromDisk(rootKey);
    expect(
      store.getState().byRoot[rootKey]?.tabs[0]?.conflict?.currentRevision,
    ).toBe("rev-2");

    // Discarding local edits MUST adopt version = 2 (rev-2), never stale version = 1.
    await store.getState().discardTabChanges(rootKey, "src/conflicted.ts");
    const afterTextDiscard = store.getState().byRoot[rootKey]?.tabs[0];
    expect(afterTextDiscard?.dirty).toBe(false);
    expect(afterTextDiscard?.conflict).toBeNull();
    expect(afterTextDiscard?.baseRevision).toBe("rev-2");
    expect(afterTextDiscard?.baseContent).toBe("const version = 2;\n");
    expect(afterTextDiscard?.draftContent).toBe("const version = 2;\n");

    // Edit again and turn disk file into binary -> discarding MUST reload binary preview from disk.
    store
      .getState()
      .updateDraftContent(
        rootKey,
        "src/conflicted.ts",
        "const version = 1000;\n",
      );
    diskPreview = {
      kind: "binary",
      relativePath: "src/conflicted.ts",
      byteLength: 512,
      extension: "ts",
      mimeType: "application/octet-stream",
    };
    await store.getState().recheckExecutionRootTabsFromDisk(rootKey);
    expect(
      store.getState().byRoot[rootKey]?.tabs[0]?.conflict?.diskContent,
    ).toEqual({ kind: "binary" });

    await store.getState().discardTabChanges(rootKey, "src/conflicted.ts");
    const afterBinaryDiscard = store.getState().byRoot[rootKey]?.tabs[0];
    expect(afterBinaryDiscard?.dirty).toBe(false);
    expect(afterBinaryDiscard?.conflict).toBeNull();
    expect(afterBinaryDiscard?.mode).toBe("preview");
    expect(afterBinaryDiscard?.preview?.kind).toBe("binary");
  });

  test("keeps open/dirty tab watching & external recheck active while Files pane is hidden and clears watches once no tabs remain", async () => {
    const disk = new Map<string, WorkspaceFilePreview>([
      [
        "deep/dirty.ts",
        makeTextPreview("deep/dirty.ts", "orig\n", { revision: "rev-1" }),
      ],
    ]);
    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) => {
        const hit = disk.get(relativePath);
        if (!hit) {
          throw new CommandFailure({
            code: "workspace_entry_not_found",
            message: "找不到指定的工作区文件或目录",
          });
        }
        return { ...hit };
      },
      writeWorkspaceFile: async () => {
        throw new Error("unexpected write");
      },
    });

    const hiddenRoot = mainExecRoot("ws-hidden");
    const rootKey = hiddenRoot.rootKey;
    await store.getState().openFileTab({
      workspaceId: "ws-hidden",
      workspaceName: "HiddenPane",
      workspacePath: "/repo/ws-hidden",
      relativePath: "deep/dirty.ts",
    });
    store.getState().enterEditMode(rootKey, "deep/dirty.ts");
    store
      .getState()
      .updateDraftContent(rootKey, "deep/dirty.ts", "local edit\n");

    let treeMounted = true;
    const watchedSnapshots: Array<{
      workspaceId: string | null;
      relativeDirs: string[];
    }> = [];
    const emitWatchEventRef: {
      current:
        | ((event: {
            workspaceId: string;
            worktreePath: string | null;
            executionRootKey: string;
            relativeDirs: string[];
          }) => void)
        | null;
    } = { current: null };

    const controller = createWorkspaceFileExternalSyncController({
      executionRoot: hiddenRoot,
      editorStore: store,
      isTreeMounted: () => treeMounted,
      getExpandedDirs: () =>
        treeMounted ? new Set<string>(["src"]) : new Set<string>(),
      watchDirectories: async (params) => {
        watchedSnapshots.push({
          workspaceId: params.workspaceId,
          relativeDirs: [...params.relativeDirs],
        });
      },
      subscribeDirectoriesChanged: async (listener) => {
        emitWatchEventRef.current = listener;
        return () => {
          emitWatchEventRef.current = null;
        };
      },
      subscribeWindowFocus: () => () => {},
      subscribeTurnTerminal: () => () => {},
    });

    await controller.start();
    // Mounted Files pane watches union of root + dirty parent dir + expanded dirs.
    expect(watchedSnapshots[watchedSnapshots.length - 1]).toEqual({
      workspaceId: "ws-hidden",
      relativeDirs: ["", "deep", "src"],
    });

    // Collapsing side pane or switching to Changes unmounts tree, falling back strictly to open/dirty tab parent dirs.
    treeMounted = false;
    await controller.syncWatchedDirs();
    expect(watchedSnapshots[watchedSnapshots.length - 1]).toEqual({
      workspaceId: "ws-hidden",
      relativeDirs: ["deep"],
    });

    // External modification while Files pane is hidden MUST still flag conflict for exit/update summaries!
    disk.set(
      "deep/dirty.ts",
      makeTextPreview("deep/dirty.ts", "external\n", { revision: "rev-2" }),
    );
    emitWatchEventRef.current?.({
      workspaceId: "ws-hidden",
      worktreePath: null,
      executionRootKey: "",
      relativeDirs: ["deep"],
    });
    await controller.flushPendingRechecks();

    const summary = store
      .getState()
      .getUnsavedFileSummaries({ workspaceId: "ws-hidden" });
    expect(summary).toEqual([
      {
        workspaceId: "ws-hidden",
        worktreePath: null,
        executionRootKey: "/repo/ws-hidden",
        workspaceName: "HiddenPane",
        relativePath: "deep/dirty.ts",
        hasConflict: true,
        missingOnDisk: false,
      },
    ]);

    // Closing the last open tab while Files pane is hidden releases all watches cleanly.
    store.getState().closeTab(rootKey, "deep/dirty.ts");
    await controller.syncWatchedDirs();
    expect(watchedSnapshots[watchedSnapshots.length - 1]).toEqual({
      workspaceId: null,
      relativeDirs: [],
    });

    controller.dispose();
  });
});
