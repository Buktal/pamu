/**
 * TDD tests for automatic deduplicated host synchronization of unsaved file buffers (`syncUnsavedBuffers`).
 * Verifies cross-workspace aggregation, keystroke deduplication, conflict/missing flag updates,
 * tab/workspace close syncing, and ordered async coalescing.
 */
import { describe, expect, test } from "bun:test";
import {
  type UnsavedFileBufferSummary,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceFilePreview,
} from "@pamu/contracts";
import { createWorkspaceFileEditorStore } from "@/features/workspace-pane/file-editor/fileEditorStore";
import { createUnsavedBuffersHostSync } from "@/features/workspace-pane/unsaved-guard/unsavedBuffersSync";
import { buildExecutionRootKey } from "@/lib/executionRoot";

// Builds a deterministic editable text file preview for unit tests.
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

describe("createUnsavedBuffersHostSync", () => {
  test("syncs dirty buffers across workspaces, deduplicates repeated keystrokes, and reflects conflict/missing/save/discard transitions", async () => {
    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "const a = 1;\n"),
      writeWorkspaceFile: async (request) => ({
        kind: "saved",
        relativePath: request.relativePath,
        revision: "rev-saved",
        byteLength: new TextEncoder().encode(request.content).byteLength,
        modifiedUnixMs: 1_700_000_001_000,
        hasUtf8Bom: request.hasUtf8Bom,
        lineEnding: request.lineEnding,
      }),
    });

    const syncedSnapshots: UnsavedFileBufferSummary[][] = [];
    const sync = createUnsavedBuffersHostSync({
      editorStore: store,
      syncFn: async (files) => {
        syncedSnapshots.push(files.map((item) => ({ ...item })));
      },
    });

    // Initial mount syncs empty state once.
    await sync.flushNow();
    expect(syncedSnapshots).toEqual([[]]);

    const root1 = buildExecutionRootKey("ws-1", null);
    const root2 = buildExecutionRootKey("ws-2", null);

    // Opening clean tabs does not trigger extra IPC calls.
    await store.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Alpha",
      workspacePath: "/repo/alpha",
      relativePath: "src/a.ts",
    });
    store.getState().enterEditMode(root1, "src/a.ts");
    await sync.flushNow();
    expect(syncedSnapshots).toHaveLength(1);

    // First edit transitions clean -> dirty and triggers exactly one sync.
    store.getState().updateDraftContent(root1, "src/a.ts", "const a = 2;\n");
    await sync.flushNow();
    expect(syncedSnapshots).toHaveLength(2);
    expect(syncedSnapshots[1]).toEqual([
      {
        workspaceId: "ws-1",
        worktreePath: null,
        executionRootKey: "/repo/alpha",
        workspaceName: "Alpha",
        relativePath: "src/a.ts",
        hasConflict: false,
        missingOnDisk: false,
      },
    ]);

    // Additional keystrokes in the same already-dirty buffer must NOT trigger redundant IPC.
    store.getState().updateDraftContent(root1, "src/a.ts", "const a = 23;\n");
    store.getState().updateDraftContent(root1, "src/a.ts", "const a = 234;\n");
    await sync.flushNow();
    expect(syncedSnapshots).toHaveLength(2);

    // Dirtying a file in a second workspace syncs both workspaces together.
    await store.getState().openFileTab({
      workspaceId: "ws-2",
      workspaceName: "Beta",
      workspacePath: "/repo/beta",
      relativePath: "README.md",
    });
    store.getState().setTabViewMode(root2, "README.md", "source");
    store.getState().enterEditMode(root2, "README.md");
    store.getState().updateDraftContent(root2, "README.md", "# Updated\n");
    await sync.flushNow();
    expect(syncedSnapshots).toHaveLength(3);
    expect(syncedSnapshots[2]).toHaveLength(2);
    expect(
      syncedSnapshots[2]?.map((f) => `${f.workspaceId}:${f.relativePath}`),
    ).toEqual(["ws-1:src/a.ts", "ws-2:README.md"]);

    // Marking a conflict updates hasConflict flag on the host.
    store.getState().applyExternalConflict(root1, "src/a.ts", {
      currentRevision: "rev-external",
      currentByteLength: 10,
      currentModifiedUnixMs: 1_700_000_002_000,
      diskContent: {
        kind: "text",
        content: "external\n",
        hasUtf8Bom: false,
        lineEnding: "lf",
      },
    });
    await sync.flushNow();
    expect(syncedSnapshots).toHaveLength(4);
    expect(syncedSnapshots[3]?.[0]?.hasConflict).toBe(true);

    // Marking missingOnDisk updates missingOnDisk flag on the host.
    store.getState().applyExternalPathChange(root2, "README.md", "deleted");
    await sync.flushNow();
    expect(syncedSnapshots).toHaveLength(5);
    expect(syncedSnapshots[4]?.[1]?.missingOnDisk).toBe(true);

    // Saving ws-1 clears it from host summaries; discarding ws-2 clears the last dirty entry.
    await store.getState().saveTab(root1, "src/a.ts");
    await sync.flushNow();
    expect(syncedSnapshots).toHaveLength(6);
    expect(syncedSnapshots[5]?.map((f) => f.relativePath)).toEqual([
      "README.md",
    ]);

    store.getState().discardTabChanges(root2, "README.md");
    await sync.flushNow();
    expect(syncedSnapshots).toHaveLength(7);
    expect(syncedSnapshots[6]).toEqual([]);

    sync.dispose();

    // After dispose, further mutations do not call syncFn.
    store
      .getState()
      .updateDraftContent(root2, "README.md", "# After dispose\n");
    expect(syncedSnapshots).toHaveLength(7);
  });

  test("serializes overlapping async sync calls so the final latest snapshot always wins", async () => {
    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "init\n"),
      writeWorkspaceFile: async () => {
        throw new Error("unused");
      },
    });
    const root1 = buildExecutionRootKey("ws-1", null);

    await store.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Alpha",
      workspacePath: "/repo/alpha",
      relativePath: "a.ts",
    });
    store.getState().enterEditMode(root1, "a.ts");

    const releaseFirstRef: { current: (() => void) | null } = { current: null };
    const delivered: UnsavedFileBufferSummary[][] = [];
    let callCount = 0;

    const sync = createUnsavedBuffersHostSync({
      editorStore: store,
      syncFn: async (files) => {
        callCount += 1;
        if (callCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstRef.current = resolve;
          });
        }
        delivered.push(files.map((item) => ({ ...item })));
      },
    });

    // While initial empty sync is still in flight, dirty then discard then dirty again.
    store.getState().updateDraftContent(root1, "a.ts", "v1\n");
    store.getState().discardTabChanges(root1, "a.ts");
    store.getState().updateDraftContent(root1, "a.ts", "v2\n");

    releaseFirstRef.current?.();
    await sync.flushNow();

    // Only initial [] and final coalesced [a.ts] were needed; final state is accurate.
    expect(delivered.length).toBe(2);
    expect(delivered[0]).toEqual([]);
    expect(delivered[1]?.map((f) => f.relativePath)).toEqual(["a.ts"]);

    sync.dispose();
  });
});
