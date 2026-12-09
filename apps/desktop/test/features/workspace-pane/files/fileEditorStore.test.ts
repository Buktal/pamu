/**
 * Behavior-driven unit tests for the per-workspace multi-file editor store and ordered save queue:
 * - Multi-file tab lifecycle, persistence across workspace/view transitions, and collapsible tree state
 * - 16-tab clean LRU eviction, 16 all-dirty rejection, and 16 MiB total dirty buffer budget gate
 * - Single-file serialized save queue preventing out-of-order writes and stale dirty clears
 * - Explicit save, discard, exit-edit guard, and save-failure recovery with traceable Error ID
 * - Clean seams for conflict handling (silent reload, conflict, path change, open/dirty paths) and safe-exit guards (UnsavedFileBufferSummary, saveAllDirtyTabs)
 */
import { describe, expect, test } from "bun:test";
import {
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceFilePreview,
  type WorkspaceFileWriteResult,
  type WriteWorkspaceFileRequest,
} from "@pamu/contracts";
import { CommandFailure } from "@/agent/errors";
import {
  MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT,
  MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT,
} from "@/features/workspace-pane/file-editor/fileEditorModel";
import {
  createWorkspaceFileEditorStore,
  type WorkspaceFileEditorTransport,
} from "@/features/workspace-pane/file-editor/fileEditorStore";
import { buildExecutionRootKey } from "@/lib/executionRoot";

function mainRootKey(workspaceId: string): string {
  return buildExecutionRootKey(workspaceId, null);
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

function createMemoryTransport(
  initialFiles: Record<string, WorkspaceFilePreview>,
): {
  transport: WorkspaceFileEditorTransport;
  files: Map<string, WorkspaceFilePreview>;
  writeCalls: WriteWorkspaceFileRequest[];
} {
  const files = new Map<string, WorkspaceFilePreview>(
    Object.entries(initialFiles),
  );
  const writeCalls: WriteWorkspaceFileRequest[] = [];
  let revCounter = 1;

  const transport: WorkspaceFileEditorTransport = {
    readWorkspaceFilePreview: async ({ relativePath }) => {
      const hit = files.get(relativePath);
      if (!hit) {
        throw new Error(`File not found: ${relativePath}`);
      }
      return { ...hit };
    },
    writeWorkspaceFile: async (request) => {
      writeCalls.push({ ...request });
      revCounter += 1;
      const nextRev = `saved-rev-${revCounter}`;
      const byteLength = new TextEncoder().encode(request.content).byteLength;
      files.set(
        request.relativePath,
        makeTextPreview(request.relativePath, request.content, {
          revision: nextRev,
          hasUtf8Bom: request.hasUtf8Bom,
          lineEnding: request.lineEnding,
        }),
      );
      return {
        kind: "saved",
        relativePath: request.relativePath,
        revision: nextRev,
        byteLength,
        modifiedUnixMs: 1_700_000_000_000 + revCounter,
        hasUtf8Bom: request.hasUtf8Bom,
        lineEnding: request.lineEnding,
      };
    },
  };

  return { transport, files, writeCalls };
}

describe("fileEditorStore — multi-file tabs, collapsible tree, and capacity upper bounds", () => {
  test("opens, switches, closes tabs per workspace independently and toggles fileTreeCollapsed", async () => {
    const { transport } = createMemoryTransport({
      "src/a.ts": makeTextPreview("src/a.ts", "const a = 1;\n"),
      "src/b.ts": makeTextPreview("src/b.ts", "const b = 2;\n"),
      "README.md": makeTextPreview("README.md", "# Docs\n"),
    });
    const store = createWorkspaceFileEditorStore(transport);

    expect(store.getState().fileTreeCollapsed).toBe(false);
    store.getState().toggleFileTreeCollapsed();
    expect(store.getState().fileTreeCollapsed).toBe(true);
    store.getState().setFileTreeCollapsed(false);
    expect(store.getState().fileTreeCollapsed).toBe(false);

    await store.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      relativePath: "src/a.ts",
    });
    await store.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      relativePath: "src/b.ts",
    });
    await store.getState().openFileTab({
      workspaceId: "ws-2",
      workspaceName: "Other",
      relativePath: "README.md",
    });

    const root1 = mainRootKey("ws-1");
    const root2 = mainRootKey("ws-2");
    const ws1 = store.getState().byRoot[root1];
    const ws2 = store.getState().byRoot[root2];
    expect(ws1?.tabs.map((t) => t.relativePath)).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
    expect(ws1?.activeTabPath).toBe("src/b.ts");
    expect(ws2?.tabs.map((t) => t.relativePath)).toEqual(["README.md"]);

    // Switching active tab and closing returns focus to nearest remaining tab.
    store.getState().selectTab(root1, "src/a.ts");
    expect(store.getState().byRoot[root1]?.activeTabPath).toBe("src/a.ts");
    store.getState().closeTab(root1, "src/a.ts");
    expect(store.getState().byRoot[root1]?.activeTabPath).toBe("src/b.ts");
    expect(store.getState().byRoot[root1]?.tabs.length).toBe(1);
  });

  test("enforces 16-tab cap by evicting least-recently-used clean tab and rejecting when all 16 tabs are dirty", async () => {
    const rootCap = mainRootKey("ws-cap");
    const fixtures: Record<string, WorkspaceFilePreview> = {};
    for (let i = 0; i <= MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT + 2; i += 1) {
      const path = `src/file-${String(i).padStart(2, "0")}.ts`;
      fixtures[path] = makeTextPreview(path, `export const n = ${i};\n`);
    }
    const { transport } = createMemoryTransport(fixtures);
    const store = createWorkspaceFileEditorStore(transport);

    // Open 16 clean tabs (file-00 .. file-15).
    for (let i = 0; i < MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT; i += 1) {
      const path = `src/file-${String(i).padStart(2, "0")}.ts`;
      const outcome = await store.getState().openFileTab({
        workspaceId: "ws-cap",
        workspaceName: "Cap",
        relativePath: path,
      });
      expect(outcome.opened).toBe(true);
    }

    // Touch file-00 so file-01 becomes the least-recently-used clean tab.
    store.getState().selectTab(rootCap, "src/file-00.ts");

    // Opening the 17th file evicts file-01 (LRU clean) and keeps file-00.
    const outcome17 = await store.getState().openFileTab({
      workspaceId: "ws-cap",
      workspaceName: "Cap",
      relativePath: "src/file-16.ts",
    });
    expect(outcome17.opened).toBe(true);
    if (outcome17.opened) {
      expect(outcome17.evictedPath).toBe("src/file-01.ts");
    }
    const openPaths =
      store.getState().byRoot[rootCap]?.tabs.map((t) => t.relativePath) ?? [];
    expect(openPaths.length).toBe(MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT);
    expect(openPaths).toContain("src/file-00.ts");
    expect(openPaths).toContain("src/file-16.ts");
    expect(openPaths).not.toContain("src/file-01.ts");

    // Now make all 16 open tabs dirty.
    for (const path of openPaths) {
      expect(store.getState().enterEditMode(rootCap, path).ok).toBe(true);
      expect(
        store.getState().updateDraftContent(rootCap, path, `// edited ${path}`),
      ).toBe(true);
    }

    // Opening another file must be rejected with `all_tabs_dirty` and leave all 16 dirty tabs untouched.
    const blocked = await store.getState().openFileTab({
      workspaceId: "ws-cap",
      workspaceName: "Cap",
      relativePath: "src/file-17.ts",
    });
    expect(blocked).toEqual({ opened: false, reason: "all_tabs_dirty" });
    expect(store.getState().byRoot[rootCap]?.notice?.kind).toBe(
      "all_tabs_dirty",
    );
    expect(store.getState().byRoot[rootCap]?.tabs.length).toBe(16);
    expect(store.getState().byRoot[rootCap]?.tabs.every((t) => t.dirty)).toBe(
      true,
    );
  });

  test("enforces 16 MiB total dirty buffer budget across tabs (allows exact 16 MiB, blocks 16 MiB + 1 byte)", async () => {
    const rootMem = mainRootKey("ws-mem");
    const twoMiB = 2 * 1024 * 1024;
    const chunk2M = "a".repeat(twoMiB);
    const fixtures: Record<string, WorkspaceFilePreview> = {};
    for (let i = 0; i < 9; i += 1) {
      const path = `data/chunk-${i}.txt`;
      fixtures[path] = makeTextPreview(path, chunk2M, {
        byteLength: twoMiB,
      });
    }
    const { transport } = createMemoryTransport(fixtures);
    const store = createWorkspaceFileEditorStore(transport);

    // Fill 8 dirty buffers to exact 16 MiB (8 * 2 MiB = 16 MiB).
    for (let i = 0; i < 8; i += 1) {
      const path = `data/chunk-${i}.txt`;
      await store.getState().openFileTab({
        workspaceId: "ws-mem",
        relativePath: path,
      });
      expect(store.getState().enterEditMode(rootMem, path).ok).toBe(true);
      // Modify 1 byte in place so size stays exact 2 MiB.
      const modified = `b${chunk2M.slice(1)}`;
      expect(store.getState().updateDraftContent(rootMem, path, modified)).toBe(
        true,
      );
    }

    expect(store.getState().getTotalDirtyBytesForRoot(rootMem)).toBe(
      MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT,
    );

    // Growing an existing dirty buffer by 1 byte beyond 16 MiB must be rejected.
    expect(
      store
        .getState()
        .updateDraftContent(rootMem, "data/chunk-0.txt", `${chunk2M}x`),
    ).toBe(false);
    expect(store.getState().byRoot[rootMem]?.notice?.kind).toBe(
      "dirty_budget_exceeded",
    );

    // Opening a 9th clean tab and trying to enter edit mode must be blocked because 16 MiB + 2 MiB > 16 MiB.
    await store.getState().openFileTab({
      workspaceId: "ws-mem",
      relativePath: "data/chunk-8.txt",
    });
    expect(store.getState().enterEditMode(rootMem, "data/chunk-8.txt")).toEqual(
      {
        ok: false,
        reason: "dirty_budget_exceeded",
      },
    );
    expect(store.getState().byRoot[rootMem]?.notice?.kind).toBe(
      "dirty_budget_exceeded",
    );
  });
});

describe("fileEditorStore — ordered save queue, discard, exit edit, and failure recovery", () => {
  test("serializes concurrent saves for the same file and never clears dirty state when newer edits arrive mid-save", async () => {
    const firstWrite = createDeferred<WorkspaceFileWriteResult>();
    const secondWrite = createDeferred<WorkspaceFileWriteResult>();
    const requests: WriteWorkspaceFileRequest[] = [];
    let activeWrites = 0;
    let maxConcurrentWrites = 0;

    const transport: WorkspaceFileEditorTransport = {
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "v0\n", { revision: "rev-0" }),
      writeWorkspaceFile: async (request) => {
        requests.push({ ...request });
        activeWrites += 1;
        maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
        try {
          return requests.length === 1
            ? await firstWrite.promise
            : await secondWrite.promise;
        } finally {
          activeWrites -= 1;
        }
      },
    };

    const rootSave = mainRootKey("ws-save");
    const store = createWorkspaceFileEditorStore(transport);
    await store.getState().openFileTab({
      workspaceId: "ws-save",
      relativePath: "src/index.ts",
    });
    expect(store.getState().enterEditMode(rootSave, "src/index.ts").ok).toBe(
      true,
    );

    // Edit to v1 and start save #1.
    store.getState().updateDraftContent(rootSave, "src/index.ts", "v1\n");
    const save1 = store.getState().saveTab(rootSave, "src/index.ts");

    // While save #1 is in flight, user types v2 and triggers save #2.
    store.getState().updateDraftContent(rootSave, "src/index.ts", "v2\n");
    const save2 = store.getState().saveTab(rootSave, "src/index.ts");

    // Only ONE write must be in flight right now!
    expect(requests.length).toBe(1);
    expect(requests[0]?.content).toBe("v1\n");
    expect(requests[0]?.expectedRevision).toBe("rev-0");

    // Complete save #1 -> dirty MUST remain true (draft is v2), and save #2 must immediately start with rev-1.
    firstWrite.resolve({
      kind: "saved",
      relativePath: "src/index.ts",
      revision: "rev-1",
      byteLength: 3,
      modifiedUnixMs: 1_700_000_001_000,
      hasUtf8Bom: false,
      lineEnding: "lf",
    });
    await save1;

    const midTab = store
      .getState()
      .byRoot[rootSave]?.tabs.find((t) => t.relativePath === "src/index.ts");
    expect(midTab?.dirty).toBe(true);
    expect(midTab?.baseRevision).toBe("rev-1");
    expect(requests.length).toBe(2);
    expect(requests[1]?.content).toBe("v2\n");
    expect(requests[1]?.expectedRevision).toBe("rev-1");

    // Complete save #2 -> now draft equals saved v2 so dirty clears to false!
    secondWrite.resolve({
      kind: "saved",
      relativePath: "src/index.ts",
      revision: "rev-2",
      byteLength: 3,
      modifiedUnixMs: 1_700_000_002_000,
      hasUtf8Bom: false,
      lineEnding: "lf",
    });
    await save2;

    expect(maxConcurrentWrites).toBe(1);
    const finalTab = store
      .getState()
      .byRoot[rootSave]?.tabs.find((t) => t.relativePath === "src/index.ts");
    expect(finalTab?.dirty).toBe(false);
    expect(finalTab?.saving).toBe(false);
    expect(finalTab?.baseRevision).toBe("rev-2");
    expect(
      finalTab?.preview?.kind === "text" ? finalTab.preview.content : "",
    ).toBe("v2\n");
  });

  test("preserves draft content and dirty state on save failure with Error ID and succeeds on retry", async () => {
    let shouldFail = true;
    const transport: WorkspaceFileEditorTransport = {
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "original\n", { revision: "rev-orig" }),
      writeWorkspaceFile: async (request) => {
        if (shouldFail) {
          throw new CommandFailure({
            code: "io_error",
            errorId: "123e4567-e89b-12d3-a456-426614174000",
            message: "没有写入权限",
          });
        }
        return {
          kind: "saved",
          relativePath: request.relativePath,
          revision: "rev-saved",
          byteLength: new TextEncoder().encode(request.content).byteLength,
          modifiedUnixMs: 1_700_000_005_000,
          hasUtf8Bom: request.hasUtf8Bom,
          lineEnding: request.lineEnding,
        };
      },
    };

    const rootErr = mainRootKey("ws-err");
    const store = createWorkspaceFileEditorStore(transport);
    await store.getState().openFileTab({
      workspaceId: "ws-err",
      relativePath: "src/config.json",
    });
    store.getState().enterEditMode(rootErr, "src/config.json");
    store
      .getState()
      .updateDraftContent(rootErr, "src/config.json", '{"edited":true}\n');

    const failed = await store.getState().saveTab(rootErr, "src/config.json");
    expect(failed.kind).toBe("error");

    const afterFail = store
      .getState()
      .byRoot[rootErr]?.tabs.find((t) => t.relativePath === "src/config.json");
    expect(afterFail?.dirty).toBe(true);
    expect(afterFail?.draftContent).toBe('{"edited":true}\n');
    expect(afterFail?.saveError?.errorId).toBe(
      "123e4567-e89b-12d3-a456-426614174000",
    );
    expect(afterFail?.saveError?.message).toContain("没有写入权限");

    // In-place retry succeeds and clears error & dirty state.
    shouldFail = false;
    const retried = await store.getState().saveTab(rootErr, "src/config.json");
    expect(retried.kind).toBe("saved");

    const afterRetry = store
      .getState()
      .byRoot[rootErr]?.tabs.find((t) => t.relativePath === "src/config.json");
    expect(afterRetry?.dirty).toBe(false);
    expect(afterRetry?.saveError).toBeNull();
    expect(afterRetry?.baseRevision).toBe("rev-saved");
  });

  test("supports discard changes and clean exit-edit while blocking silent exit while dirty", async () => {
    const rootEdit = mainRootKey("ws-edit");
    const { transport } = createMemoryTransport({
      "src/note.md": makeTextPreview("src/note.md", "# Title\n"),
    });
    const store = createWorkspaceFileEditorStore(transport);

    await store.getState().openFileTab({
      workspaceId: "ws-edit",
      relativePath: "src/note.md",
    });
    // Markdown starts in rendered preview -> must switch to source first.
    expect(store.getState().enterEditMode(rootEdit, "src/note.md")).toEqual({
      ok: false,
      reason: "not_editable",
    });
    store.getState().setTabViewMode(rootEdit, "src/note.md", "source");
    expect(store.getState().enterEditMode(rootEdit, "src/note.md").ok).toBe(
      true,
    );

    store
      .getState()
      .updateDraftContent(rootEdit, "src/note.md", "# Modified\n");
    expect(store.getState().exitEditMode(rootEdit, "src/note.md")).toEqual({
      exited: false,
      reason: "dirty",
    });

    const beforeDiscardNonce =
      store.getState().byRoot[rootEdit]?.tabs[0]?.editorResetNonce ?? 0;
    store.getState().discardTabChanges(rootEdit, "src/note.md");
    const afterDiscard = store.getState().byRoot[rootEdit]?.tabs[0];
    expect(afterDiscard?.dirty).toBe(false);
    expect(afterDiscard?.draftContent).toBe("# Title\n");
    expect(afterDiscard?.editorResetNonce).toBe(beforeDiscardNonce + 1);

    expect(store.getState().exitEditMode(rootEdit, "src/note.md")).toEqual({
      exited: true,
    });
    expect(store.getState().byRoot[rootEdit]?.tabs[0]?.mode).toBe("preview");
  });

  test("exposes clean downstream seams for file sync (conflict / path_changed / silent refresh) and safe-exit guards (UnsavedFileBufferSummary / saveAllDirtyTabs)", async () => {
    const rootSeam = mainRootKey("ws-seam");
    let mode: "conflict" | "path_changed" | "saved" = "conflict";
    let diskText = "initial\n";
    let diskRev = "rev-init";

    const transport: WorkspaceFileEditorTransport = {
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, diskText, { revision: diskRev }),
      writeWorkspaceFile: async (request) => {
        if (mode === "conflict") {
          return {
            kind: "conflict",
            relativePath: request.relativePath,
            currentRevision: "rev-agent",
            currentByteLength: 14,
            currentModifiedUnixMs: 1_700_000_010_000,
            diskContent: {
              kind: "text",
              content: "agent-written\n",
              hasUtf8Bom: false,
              lineEnding: "lf",
            },
          };
        }
        if (mode === "path_changed") {
          return {
            kind: "path_changed",
            relativePath: request.relativePath,
            reason: "deleted",
          };
        }
        return {
          kind: "saved",
          relativePath: request.relativePath,
          revision: "rev-ok",
          byteLength: new TextEncoder().encode(request.content).byteLength,
          modifiedUnixMs: 1_700_000_020_000,
          hasUtf8Bom: request.hasUtf8Bom,
          lineEnding: request.lineEnding,
        };
      },
    };

    const store = createWorkspaceFileEditorStore(transport);
    await store.getState().openFileTab({
      workspaceId: "ws-seam",
      workspaceName: "Pamu",
      workspacePath: "/repo/ws-seam",
      relativePath: "src/clean.ts",
    });
    await store.getState().openFileTab({
      workspaceId: "ws-seam",
      workspaceName: "Pamu",
      workspacePath: "/repo/ws-seam",
      relativePath: "src/conflict.ts",
    });

    // Silent refresh updates clean tab without toggling loading.
    diskText = "silently updated\n";
    diskRev = "rev-disk-2";
    await store.getState().refreshTabFromDisk(rootSeam, "src/clean.ts");
    const cleanTab = store
      .getState()
      .byRoot[rootSeam]?.tabs.find((t) => t.relativePath === "src/clean.ts");
    expect(cleanTab?.loading).toBe(false);
    expect(cleanTab?.baseRevision).toBe("rev-disk-2");
    expect(cleanTab?.baseContent).toBe("silently updated\n");

    // Dirty tab hitting CAS conflict retains draft and exposes UnsavedFileBufferSummary with hasConflict: true.
    store.getState().enterEditMode(rootSeam, "src/conflict.ts");
    store
      .getState()
      .updateDraftContent(rootSeam, "src/conflict.ts", "user draft\n");
    const batchResult = await store
      .getState()
      .saveAllDirtyTabs({ workspaceId: "ws-seam" });
    expect(batchResult.ok).toBe(false);
    if (!batchResult.ok) {
      expect(batchResult.failedTab).toEqual({
        workspaceId: "ws-seam",
        worktreePath: null,
        rootKey: rootSeam,
        executionRootKey: "/repo/ws-seam",
        relativePath: "src/conflict.ts",
      });
    }

    const summaries = store.getState().getUnsavedFileSummaries();
    expect(summaries).toEqual([
      {
        workspaceId: "ws-seam",
        worktreePath: null,
        executionRootKey: "/repo/ws-seam",
        workspaceName: "Pamu",
        relativePath: "src/conflict.ts",
        hasConflict: true,
        missingOnDisk: false,
      },
    ]);
    expect(store.getState().getOpenAndDirtyPathsForRoot(rootSeam)).toEqual([
      "src/clean.ts",
      "src/conflict.ts",
    ]);

    // Path-changed result marks missingOnDisk while keeping draft intact.
    mode = "path_changed";
    await store.getState().saveTab(rootSeam, "src/conflict.ts");
    expect(store.getState().getUnsavedFileSummaries()[0]?.missingOnDisk).toBe(
      true,
    );
  });
});
