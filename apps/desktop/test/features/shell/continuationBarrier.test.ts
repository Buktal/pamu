/**
 * Unit tests for the shared `continuationBarrier` deep module:
 * - Exit continuation classification (`unsaved_only`, `active_work_only`, `combined`, `none`)
 * - Decoupled exit-settling lock releaser registration and invocation
 * - `focusFailedSaveTab` navigation, Files pane reveal, tab focus, and localized abort notices
 * - `runSaveAndContinueBarrier` and `runDiscardAndContinueBarrier` across `single_tab`, `workspace`, and `all` scopes
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  type RuntimeExitSummary,
  type UnsavedFileBufferSummary,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceFilePreview,
  type WorkspaceFileWriteResult,
} from "@pamu/contracts";
import {
  classifyExitContinuationMode,
  focusFailedSaveTab,
  registerExitSettlingReleaser,
  releaseExitSettlingLock,
  runDiscardAndContinueBarrier,
  runSaveAndContinueBarrier,
} from "@/features/shell/lifecycle/continuationBarrier";
import { createWorkspaceFileEditorStore } from "@/features/workspace-pane/file-editor/fileEditorStore";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { useLayoutStore, useNavigationStore, useNoticeStore } from "@/state";

// Builds a deterministic text preview fixture for barrier unit tests.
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

// Seeds one edited dirty tab in an isolated test editor store.
async function seedDirtyTab(
  editorStore: ReturnType<typeof createWorkspaceFileEditorStore>,
  workspaceId: string,
  workspaceName: string,
  relativePath: string,
  draft: string,
): Promise<string> {
  const rootKey = buildExecutionRootKey(workspaceId, null);
  await editorStore.getState().openFileTab({
    workspaceId,
    workspaceName,
    workspacePath: `/repo/${workspaceId}`,
    relativePath,
  });
  editorStore.getState().enterEditMode(rootKey, relativePath);
  editorStore.getState().updateDraftContent(rootKey, relativePath, draft);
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

describe("classifyExitContinuationMode", () => {
  test("classifies RuntimeExitSummary and updater confirmation payloads consistently", () => {
    expect(classifyExitContinuationMode(null)).toBe("none");
    expect(classifyExitContinuationMode(undefined)).toBe("none");

    const emptySummary: RuntimeExitSummary = {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      unsavedFiles: [],
      activeGitDeliveries: [],
      activeCompactions: [],
    };
    expect(classifyExitContinuationMode(emptySummary)).toBe("none");

    const unsavedOnly: RuntimeExitSummary = {
      ...emptySummary,
      unsavedFiles: [
        {
          workspaceId: "ws-1",
          workspaceName: "Pamu",
          relativePath: "src/a.ts",
          hasConflict: false,
          missingOnDisk: false,
        },
      ],
    };
    expect(classifyExitContinuationMode(unsavedOnly)).toBe("unsaved_only");

    const activeWorkOnly: RuntimeExitSummary = {
      ...emptySummary,
      pendingInteractions: [
        {
          threadId: "th-1",
          threadTitle: "Task",
          turnId: "turn-1",
          requestId: "req-1",
          kind: "approval",
          summary: "Approve command",
        },
      ],
    };
    expect(classifyExitContinuationMode(activeWorkOnly)).toBe(
      "active_work_only",
    );

    expect(
      classifyExitContinuationMode({
        activeTurns: 1,
        pendingApprovals: 0,
        unsavedFiles: 2,
        summary: emptySummary,
      }),
    ).toBe("combined");

    expect(
      classifyExitContinuationMode({
        activeTurns: 0,
        pendingApprovals: 1,
        unsavedFiles: 0,
        summary: unsavedOnly,
      }),
    ).toBe("combined");
  });
});

describe("exit-settling releaser registry", () => {
  test("invokes all registered releasers and stops invoking disposed callbacks", () => {
    let callsA = 0;
    let callsB = 0;
    const disposeA = registerExitSettlingReleaser(() => {
      callsA += 1;
    });
    const disposeB = registerExitSettlingReleaser(() => {
      callsB += 1;
    });

    releaseExitSettlingLock();
    expect(callsA).toBe(1);
    expect(callsB).toBe(1);

    disposeA();
    releaseExitSettlingLock();
    expect(callsA).toBe(1);
    expect(callsB).toBe(2);

    disposeB();
    releaseExitSettlingLock();
    expect(callsB).toBe(2);
  });
});

describe("focusFailedSaveTab", () => {
  test("switches workspace or exits settings view, opens Files pane, focuses tab, and surfaces outcome-specific notice", async () => {
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "orig\n"),
      writeWorkspaceFile: async () => {
        throw new Error("unused");
      },
    });
    await seedDirtyTab(editorStore, "ws-1", "Alpha", "src/a.ts", "edit-a\n");
    await seedDirtyTab(editorStore, "ws-2", "Beta", "src/b.ts", "edit-b\n");

    useNavigationStore.setState({
      activeView: "settings",
      activeWorkspaceId: "ws-1",
    });
    useLayoutStore.setState({
      sidePaneOpen: false,
      sidePaneTab: "changes",
    });

    const root1 = buildExecutionRootKey("ws-1", null);
    const root2 = buildExecutionRootKey("ws-2", null);

    focusFailedSaveTab(
      {
        workspaceId: "ws-1",
        worktreePath: null,
        rootKey: root1,
        executionRootKey: "/repo/ws-1",
        relativePath: "src/a.ts",
      },
      {
        kind: "path_changed",
        result: {
          kind: "path_changed",
          relativePath: "src/a.ts",
          reason: "deleted",
        },
      },
      {
        editorStore,
        translate: (key, params) => `${key}:${String(params?.path ?? "")}`,
      },
    );

    expect(useNavigationStore.getState().activeView).toBe("home");
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-1");
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneTab).toBe("files");
    expect(editorStore.getState().byRoot[root1]?.activeTabPath).toBe(
      "src/a.ts",
    );
    expect(useNoticeStore.getState().errorMessage).toBe(
      "files.unsavedGuardSaveAbortedPathChanged:src/a.ts",
    );

    // Cross-workspace failure navigates via startNewTask to the offending workspace.
    focusFailedSaveTab(
      {
        workspaceId: "ws-2",
        worktreePath: null,
        rootKey: root2,
        executionRootKey: "/repo/ws-2",
        relativePath: "src/b.ts",
      },
      {
        kind: "error",
        error: {
          message: "Permission denied",
          code: "io_error",
          errorId: null,
        },
      },
      {
        editorStore,
        translate: (key, params) => `${key}:${String(params?.path ?? "")}`,
      },
    );
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-2");
    expect(useNoticeStore.getState().errorMessage).toBe(
      "files.unsavedGuardSaveAbortedError:src/b.ts",
    );
  });
});

describe("runSaveAndContinueBarrier and runDiscardAndContinueBarrier", () => {
  test("saves and proceeds across single_tab, workspace (with closeWorkspaceTabs), and all scopes", async () => {
    const written: string[] = [];
    const synced: UnsavedFileBufferSummary[][] = [];
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "base\n"),
      writeWorkspaceFile: async (request) => {
        written.push(`${request.workspaceId}:${request.relativePath}`);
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

    const root1 = await seedDirtyTab(
      editorStore,
      "ws-1",
      "Alpha",
      "src/a.ts",
      "edit-a\n",
    );
    await seedDirtyTab(editorStore, "ws-1", "Alpha", "src/b.ts", "edit-b\n");
    await seedDirtyTab(editorStore, "ws-2", "Beta", "README.md", "edit-r\n");

    // 1. single_tab saves only src/a.ts and invokes onProceed.
    const singleOutcome = await runSaveAndContinueBarrier({
      scope: {
        kind: "single_tab",
        workspaceId: "ws-1",
        worktreePath: null,
        rootKey: root1,
        executionRootKey: "/repo/ws-1",
        relativePath: "src/a.ts",
      },
      editorStore,
      syncUnsavedFn: async (files) => {
        synced.push(files);
      },
      onProceed: () => {
        editorStore.getState().closeTab(root1, "src/a.ts");
        return "closed-a";
      },
    });
    expect(singleOutcome).toEqual({ status: "completed", value: "closed-a" });
    expect(written).toEqual(["ws-1:src/a.ts"]);

    // 2. workspace with closeWorkspaceTabs saves remaining ws-1 dirty tab and clears ws-1 slice.
    const wsOutcome = await runSaveAndContinueBarrier({
      scope: {
        kind: "workspace",
        workspaceId: "ws-1",
        closeWorkspaceTabs: true,
      },
      editorStore,
      syncUnsavedFn: async (files) => {
        synced.push(files);
      },
      onProceed: () => "removed-ws-1",
    });
    expect(wsOutcome).toEqual({ status: "completed", value: "removed-ws-1" });
    expect(written).toEqual(["ws-1:src/a.ts", "ws-1:src/b.ts"]);
    expect(editorStore.getState().byRoot[root1]).toBeUndefined();

    // 3. all saves ws-2 and runs continuation.
    const allOutcome = await runSaveAndContinueBarrier({
      scope: { kind: "all" },
      editorStore,
      syncUnsavedFn: async (files) => {
        synced.push(files);
      },
      onProceed: () => "exited",
      syncAfterProceed: false,
    });
    expect(allOutcome).toEqual({ status: "completed", value: "exited" });
    expect(written).toEqual([
      "ws-1:src/a.ts",
      "ws-1:src/b.ts",
      "ws-2:README.md",
    ]);
    expect(synced[synced.length - 1]).toEqual([]);
  });

  test("aborts save-and-continue on first conflict, runs onBeforeFocusFailure, and skips onProceed", async () => {
    const events: string[] = [];
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "base\n"),
      writeWorkspaceFile: async (
        request,
      ): Promise<WorkspaceFileWriteResult> => ({
        kind: "conflict",
        relativePath: request.relativePath,
        currentRevision: "rev-disk",
        currentByteLength: 5,
        currentModifiedUnixMs: 1_700_000_009_000,
        diskContent: {
          kind: "text",
          content: "disk\n",
          hasUtf8Bom: false,
          lineEnding: "lf",
        },
      }),
    });

    const root1 = await seedDirtyTab(
      editorStore,
      "ws-1",
      "Alpha",
      "src/conflict.ts",
      "local\n",
    );

    const outcome = await runSaveAndContinueBarrier({
      scope: {
        kind: "single_tab",
        workspaceId: "ws-1",
        worktreePath: null,
        rootKey: root1,
        executionRootKey: "/repo/ws-1",
        relativePath: "src/conflict.ts",
      },
      editorStore,
      syncUnsavedFn: async () => {},
      onBeforeFocusFailure: () => {
        events.push("before-focus");
      },
      onProceed: () => {
        events.push("proceed");
      },
    });

    expect(outcome.status).toBe("aborted");
    if (outcome.status === "aborted") {
      expect(outcome.failedTab).toMatchObject({
        workspaceId: "ws-1",
        worktreePath: null,
        rootKey: root1,
        relativePath: "src/conflict.ts",
      });
      expect(outcome.outcome.kind).toBe("conflict");
    }
    expect(events).toEqual(["before-focus"]);
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneTab).toBe("files");
  });

  test("discards buffers and flushes host barrier state before global continuation on scope=all", async () => {
    const order: string[] = [];
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "base\n"),
      writeWorkspaceFile: async () => {
        throw new Error("should not write on discard");
      },
    });

    await seedDirtyTab(editorStore, "ws-1", "Alpha", "src/a.ts", "dirty\n");
    await seedDirtyTab(editorStore, "ws-2", "Beta", "src/b.ts", "dirty\n");

    const result = await runDiscardAndContinueBarrier({
      scope: { kind: "all" },
      editorStore,
      syncUnsavedFn: async (files) => {
        order.push(`sync:${files.length}`);
      },
      onProceed: () => {
        order.push("proceed");
        return 42;
      },
    });

    expect(result).toBe(42);
    expect(order).toEqual(["sync:0", "proceed"]);
    expect(editorStore.getState().getUnsavedFileSummaries()).toEqual([]);
  });
});
