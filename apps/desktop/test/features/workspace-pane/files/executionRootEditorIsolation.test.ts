/**
 * Behavior-driven TDD tests verifying ExecutionRoot isolation for the multi-file editor store,
 * CodeMirror buffer registry, host unsaved-buffer sync, and cross-worktree unsaved guards.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type DesktopUpdateState,
  type Thread,
  type UnsavedFileBufferSummary,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceFilePreview,
  type WorkspaceFileWriteResult,
  type WriteWorkspaceFileRequest,
} from "@pamu/contracts";
import { useLifecycleStore } from "@/features/shell/lifecycle/lifecycleStore";
import { useUpdaterStore } from "@/features/updater/updaterStore";
import {
  clearAllCodeMirrorBuffers,
  getCodeMirrorBuffer,
  setCodeMirrorBuffer,
} from "@/features/workspace-pane/file-editor/codeMirrorBufferRegistry";
import {
  MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT,
  MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT,
} from "@/features/workspace-pane/file-editor/fileEditorModel";
import {
  createWorkspaceFileEditorStore,
  getExecutionRootFileEditorSlice,
} from "@/features/workspace-pane/file-editor/fileEditorStore";
import { createUnsavedBuffersHostSync } from "@/features/workspace-pane/unsaved-guard/unsavedBuffersSync";
import { createUnsavedGuardStore } from "@/features/workspace-pane/unsaved-guard/unsavedGuardStore";
import {
  buildExecutionRootKey,
  THREADS_QUERY_KEY,
} from "@/features/workspaces";
import { appQueryClient } from "@/lib/queryClient";
import { useLayoutStore, useNavigationStore, useNoticeStore } from "@/state";
import {
  installTestTransports,
  resetTestTransports,
} from "../../../support/transportHarness";
import { resetUpdaterStoreForTesting } from "../../updater/resetUpdaterStore";

function makeTextPreview(
  relativePath: string,
  content: string,
  revisionSuffix: string,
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
    revision: `rev-${revisionSuffix}-${relativePath}`,
    modifiedUnixMs: 1_700_000_000_000,
    hasUtf8Bom: false,
    lineEnding: "lf",
  };
}

afterEach(() => {
  resetTestTransports();
  resetUpdaterStoreForTesting();
  clearAllCodeMirrorBuffers();
  appQueryClient.removeQueries({ queryKey: THREADS_QUERY_KEY });
  useLifecycleStore.setState({
    exitPrompt: null,
    exitSettling: false,
    exitSaving: false,
  });
  useNavigationStore.getState().reset();
  useLayoutStore.setState({ sidePaneOpen: false, sidePaneTab: "files" });
  useNoticeStore.getState().reset();
});

describe("ExecutionRoot editor & unsaved-guard isolation", () => {
  test("isolates identical relativePath buffers, CodeMirror cache, and worktreePath IPC writes across main root and worktree", async () => {
    const readCalls: Array<{
      workspaceId: string;
      relativePath: string;
      worktreePath?: string | null;
    }> = [];
    const writeCalls: WriteWorkspaceFileRequest[] = [];

    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async (params) => {
        readCalls.push({ ...params });
        const origin = params.worktreePath ? "wt-a" : "main";
        return makeTextPreview(params.relativePath, `// ${origin}\n`, origin);
      },
      writeWorkspaceFile: async (request) => {
        writeCalls.push({ ...request });
        return {
          kind: "saved",
          relativePath: request.relativePath,
          revision: `saved-${request.worktreePath ? "wt-a" : "main"}`,
          byteLength: new TextEncoder().encode(request.content).byteLength,
          modifiedUnixMs: 1_700_000_001_000,
          hasUtf8Bom: request.hasUtf8Bom,
          lineEnding: request.lineEnding,
        };
      },
    });

    const mainKey = buildExecutionRootKey("ws-1", null);
    const wtAKey = buildExecutionRootKey("ws-1", "/wt/a/pamu");

    await store.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      workspacePath: "/repos/pamu",
      worktreePath: null,
      relativePath: "src/app.ts",
    });
    await store.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
      relativePath: "src/app.ts",
    });

    expect(readCalls).toEqual([
      { workspaceId: "ws-1", worktreePath: null, relativePath: "src/app.ts" },
      {
        workspaceId: "ws-1",
        worktreePath: "/wt/a/pamu",
        relativePath: "src/app.ts",
      },
    ]);

    store.getState().enterEditMode(mainKey, "src/app.ts");
    store
      .getState()
      .updateDraftContent(mainKey, "src/app.ts", "// main edit\n");
    store.getState().enterEditMode(wtAKey, "src/app.ts");
    store.getState().updateDraftContent(wtAKey, "src/app.ts", "// wt-a edit\n");

    setCodeMirrorBuffer(mainKey, "src/app.ts", {
      state: "cm-main",
      scroll: 10,
      resetNonce: 0,
    });
    setCodeMirrorBuffer(wtAKey, "src/app.ts", {
      state: "cm-wt-a",
      scroll: 40,
      resetNonce: 0,
    });

    expect(
      getExecutionRootFileEditorSlice(store.getState().byRoot, mainKey).tabs[0]
        ?.draftContent,
    ).toBe("// main edit\n");
    expect(
      getExecutionRootFileEditorSlice(store.getState().byRoot, wtAKey).tabs[0]
        ?.draftContent,
    ).toBe("// wt-a edit\n");
    expect(getCodeMirrorBuffer(mainKey, "src/app.ts")?.state).toBe("cm-main");
    expect(getCodeMirrorBuffer(wtAKey, "src/app.ts")?.state).toBe("cm-wt-a");

    // Saving worktree tab forwards worktreePath and leaves main tab dirty & untouched.
    await store.getState().saveTab(wtAKey, "src/app.ts");
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0]?.worktreePath).toBe("/wt/a/pamu");
    expect(writeCalls[0]?.content).toBe("// wt-a edit\n");
    expect(store.getState().getDirtyPathsForRoot(wtAKey)).toEqual([]);
    expect(store.getState().getDirtyPathsForRoot(mainKey)).toEqual([
      "src/app.ts",
    ]);
  });

  test("grants independent 16-tab and 16 MiB dirty-buffer budgets per execution root", async () => {
    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "init\n", "base"),
      writeWorkspaceFile: async () => {
        throw new Error("unused");
      },
    });

    const mainKey = buildExecutionRootKey("ws-1", null);
    const wtAKey = buildExecutionRootKey("ws-1", "/wt/a/pamu");

    // Fill all 16 dirty tabs in main root.
    for (let i = 0; i < MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT; i += 1) {
      const path = `src/f${i}.ts`;
      await store.getState().openFileTab({
        workspaceId: "ws-1",
        workspaceName: "Pamu",
        workspacePath: "/repos/pamu",
        worktreePath: null,
        relativePath: path,
      });
      store.getState().enterEditMode(mainKey, path);
      store.getState().updateDraftContent(mainKey, path, `dirty-${i}\n`);
    }

    // 17th tab in main root is rejected because all 16 main tabs are dirty.
    const blockedMain = await store.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      workspacePath: "/repos/pamu",
      worktreePath: null,
      relativePath: "src/overflow.ts",
    });
    expect(blockedMain).toEqual({ opened: false, reason: "all_tabs_dirty" });

    // Worktree A still has its own independent 16-tab cap and 16 MiB dirty budget.
    const openedWt = await store.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
      relativePath: "src/big.ts",
    });
    expect(openedWt.opened).toBe(true);
    store.getState().enterEditMode(wtAKey, "src/big.ts");
    const tenMiB = "a".repeat(10 * 1024 * 1024);
    expect(
      store.getState().updateDraftContent(wtAKey, "src/big.ts", tenMiB),
    ).toBe(true);
    expect(store.getState().getTotalDirtyBytesForRoot(wtAKey)).toBe(
      10 * 1024 * 1024,
    );

    // Main root also still fits its own 10 MiB within its own 16 MiB budget.
    expect(
      store.getState().updateDraftContent(mainKey, "src/f0.ts", tenMiB),
    ).toBe(true);
    expect(store.getState().getTotalDirtyBytesForRoot(mainKey)).toBeGreaterThan(
      10 * 1024 * 1024,
    );
    expect(store.getState().getTotalDirtyBytesForRoot(mainKey)).toBeLessThan(
      MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT,
    );
  });

  test("syncs distinct worktreePath and executionRootKey summaries and aggregates across roots on cross-workspace switch without interrupting same-workspace worktree switch", async () => {
    const writeCalls: WriteWorkspaceFileRequest[] = [];
    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath, worktreePath }) =>
        makeTextPreview(
          relativePath,
          `base-${worktreePath ?? "main"}\n`,
          worktreePath ?? "main",
        ),
      writeWorkspaceFile: async (
        request,
      ): Promise<WorkspaceFileWriteResult> => {
        writeCalls.push({ ...request });
        if (request.worktreePath === "/wt/a/pamu") {
          return {
            kind: "conflict",
            relativePath: request.relativePath,
            currentRevision: "rev-disk",
            currentByteLength: 8,
            currentModifiedUnixMs: 1_700_000_009_000,
            diskContent: {
              kind: "text",
              content: "disk-wt\n",
              hasUtf8Bom: false,
              lineEnding: "lf",
            },
          };
        }
        return {
          kind: "saved",
          relativePath: request.relativePath,
          revision: "rev-saved",
          byteLength: new TextEncoder().encode(request.content).byteLength,
          modifiedUnixMs: 1_700_000_002_000,
          hasUtf8Bom: false,
          lineEnding: "lf",
        };
      },
    });

    const syncedSnapshots: UnsavedFileBufferSummary[][] = [];
    const hostSync = createUnsavedBuffersHostSync({
      editorStore: store,
      syncFn: async (files) => {
        syncedSnapshots.push(files.map((item) => ({ ...item })));
      },
    });
    const guardStore = createUnsavedGuardStore({
      editorStore: store,
      syncUnsavedFn: async () => {},
    });

    const mainKey = buildExecutionRootKey("ws-1", null);
    const wtAKey = buildExecutionRootKey("ws-1", "/wt/a/pamu");

    await store.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      workspacePath: "/repos/pamu",
      worktreePath: null,
      relativePath: "src/shared.ts",
    });
    store.getState().enterEditMode(mainKey, "src/shared.ts");
    store
      .getState()
      .updateDraftContent(mainKey, "src/shared.ts", "dirty-main\n");

    await store.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
      relativePath: "src/shared.ts",
    });
    store.getState().enterEditMode(wtAKey, "src/shared.ts");
    store
      .getState()
      .updateDraftContent(wtAKey, "src/shared.ts", "dirty-wt-a\n");

    await hostSync.flushNow();
    const latestSummaries = syncedSnapshots[syncedSnapshots.length - 1] ?? [];
    expect(latestSummaries).toEqual([
      {
        workspaceId: "ws-1",
        worktreePath: null,
        executionRootKey: "/repos/pamu",
        workspaceName: "Pamu",
        relativePath: "src/shared.ts",
        hasConflict: false,
        missingOnDisk: false,
      },
      {
        workspaceId: "ws-1",
        worktreePath: "/wt/a/pamu",
        executionRootKey: "/wt/a/pamu",
        workspaceName: "Pamu",
        relativePath: "src/shared.ts",
        hasConflict: false,
        missingOnDisk: false,
      },
    ]);

    // Same-workspace thread switch across worktrees NEVER opens a modal and keeps both dirty buffers intact.
    let switchedSameWorkspace = false;
    const sameWsImmediate = guardStore.getState().requestWorkspaceSwitch({
      fromWorkspaceId: "ws-1",
      toWorkspaceId: "ws-1",
      onProceed: () => {
        switchedSameWorkspace = true;
      },
    });
    expect(sameWsImmediate).toBe(true);
    expect(switchedSameWorkspace).toBe(true);
    expect(guardStore.getState().prompt).toBeNull();
    expect(
      store.getState().getUnsavedFileSummaries({ workspaceId: "ws-1" }),
    ).toHaveLength(2);

    // Cross-workspace switch intercepts BOTH main + worktree dirty buffers and aborts on worktree conflict.
    let switchedOtherWorkspace = false;
    const crossWsImmediate = guardStore.getState().requestWorkspaceSwitch({
      fromWorkspaceId: "ws-1",
      toWorkspaceId: "ws-2",
      onProceed: () => {
        switchedOtherWorkspace = true;
      },
    });
    expect(crossWsImmediate).toBe(false);
    const prompt = guardStore.getState().prompt;
    expect(prompt?.kind).toBe("switch_workspace");
    if (prompt?.kind === "switch_workspace") {
      expect(prompt.files).toHaveLength(2);
    }

    const saveOutcome = await guardStore.getState().saveAndContinue();
    expect(saveOutcome.status).toBe("aborted");
    expect(switchedOtherWorkspace).toBe(false);
    if (saveOutcome.status === "aborted") {
      expect(saveOutcome.failedTab).toEqual({
        workspaceId: "ws-1",
        worktreePath: "/wt/a/pamu",
        rootKey: wtAKey,
        executionRootKey: "/wt/a/pamu",
        relativePath: "src/shared.ts",
      });
    }
    expect(writeCalls.map((c) => c.worktreePath)).toEqual([null, "/wt/a/pamu"]);

    // Closing one worktree's tabs clears only that execution root without touching main root.
    store.getState().closeExecutionRootTabs(wtAKey);
    expect(store.getState().byRoot[wtAKey]).toBeUndefined();
    expect(store.getState().byRoot[mainKey]?.tabs).toHaveLength(1);

    hostSync.dispose();
  });

  test("aggregates main and worktree dirty buffers in safe-exit and auto-update barriers and focuses the offending execution root on abort", async () => {
    let conflictTarget: "main" | "worktree" | null = "worktree";
    const writtenRoots: Array<string | null | undefined> = [];
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath, worktreePath }) =>
        makeTextPreview(
          relativePath,
          `base-${worktreePath ?? "main"}\n`,
          worktreePath ?? "main",
        ),
      writeWorkspaceFile: async (
        request,
      ): Promise<WorkspaceFileWriteResult> => {
        writtenRoots.push(request.worktreePath);
        const isWorktree = Boolean(request.worktreePath);
        if (
          (conflictTarget === "worktree" && isWorktree) ||
          (conflictTarget === "main" && !isWorktree)
        ) {
          return {
            kind: "conflict",
            relativePath: request.relativePath,
            currentRevision: "rev-disk",
            currentByteLength: 8,
            currentModifiedUnixMs: 1_700_000_009_000,
            diskContent: {
              kind: "text",
              content: "disk-conflict\n",
              hasUtf8Bom: false,
              lineEnding: "lf",
            },
          };
        }
        return {
          kind: "saved",
          relativePath: request.relativePath,
          revision: "rev-saved",
          byteLength: new TextEncoder().encode(request.content).byteLength,
          modifiedUnixMs: 1_700_000_002_000,
          hasUtf8Bom: false,
          lineEnding: "lf",
        };
      },
    });

    const baseThread = (
      id: string,
      worktreePath: string | null,
      worktreeBranch: string | null,
    ): Thread => ({
      id,
      workspaceId: "ws-1",
      workspace: worktreePath ?? "/repos/pamu",
      worktreePath,
      worktreeBranch,
      executionRootAvailable: true,
      provider: {
        provider: "claude",
        instanceId: "claude",
        executablePath: null,
        serverUrl: null,
        driverConfig: null,
      },
      instanceId: "claude",
      instanceDisplayName: null,
      instanceAccentColor: null,
      instanceDeleted: false,
      title: id,
      titleLocked: false,
      nativeSession: null,
      activeBindingId: null,
      bindingCount: 1,
      forkedFromThreadId: null,
      forkedFromTurnId: null,
      forkedFromTurnOrdinal: null,
      importedFromNative: false,
      importSourceProvider: null,
      importHistoryTruncated: false,
      importedAt: null,
      contextUsage: null,
      contextUsagePending: false,
      permissionMode: "auto_edit",
      modelId: null,
      reasoningEffort: null,
      pinnedAt: null,
      archivedAt: null,
      createdAt: 1000,
      updatedAt: 1000,
    });
    appQueryClient.setQueryData<Thread[]>(THREADS_QUERY_KEY, [
      baseThread("th-main", null, null),
      baseThread("th-wt-a", "/wt/a/pamu", "pamu/a"),
    ]);

    const mainKey = buildExecutionRootKey("ws-1", null);
    const wtAKey = buildExecutionRootKey("ws-1", "/wt/a/pamu");
    await editorStore.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      workspacePath: "/repos/pamu",
      worktreePath: null,
      relativePath: "src/shared.ts",
    });
    editorStore.getState().enterEditMode(mainKey, "src/shared.ts");
    editorStore
      .getState()
      .updateDraftContent(mainKey, "src/shared.ts", "dirty-main\n");

    await editorStore.getState().openFileTab({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
      relativePath: "src/shared.ts",
    });
    editorStore.getState().enterEditMode(wtAKey, "src/shared.ts");
    editorStore
      .getState()
      .updateDraftContent(wtAKey, "src/shared.ts", "dirty-wt-a\n");

    // 1. Safe Exit aggregates both main + worktree dirty buffers; conflict in worktree focuses `th-wt-a`.
    useNavigationStore.getState().selectThread("th-main", "ws-1");
    let confirmedExits = 0;
    const exitAbort = await useLifecycleStore.getState().saveAllAndExit({
      editorStore,
      syncUnsavedFn: async () => {},
      confirmHostExitFn: async () => {
        confirmedExits += 1;
      },
      cancelHostExitFn: async () => {},
    });
    expect(exitAbort.ok).toBe(false);
    expect(confirmedExits).toBe(0);
    expect(useNavigationStore.getState().activeThreadId).toBe("th-wt-a");
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneTab).toBe("files");
    expect(writtenRoots).toEqual([null, "/wt/a/pamu"]);

    // 2. Re-dirty main root while active thread is `th-wt-a`; conflict in main root during auto-update focuses `th-main`.
    editorStore
      .getState()
      .updateDraftContent(mainKey, "src/shared.ts", "dirty-main-2\n");
    conflictTarget = "main";
    const downloadedState: DesktopUpdateState = {
      status: "downloaded",
      currentVersion: "0.1.0",
      availableVersion: "0.2.0",
      downloadedVersion: "0.2.0",
      releaseNotes: "notes",
      releaseDate: "2026-12-01T00:00:00Z",
      downloadUrl: null,
      inAppUpdateSupported: true,
      packagingKind: "nsis",
      checkedAt: null,
      downloadProgress: null,
      message: null,
      errorContext: null,
      errorId: null,
      canRetry: false,
      endpointOverridden: false,
    };
    let confirmedInstalls = 0;
    installTestTransports({
      shell: {
        syncUnsavedBuffers: async () => {},
        installUpdateAndRestart: async (options) => {
          if (options?.confirmed) {
            confirmedInstalls += 1;
            return {
              kind: "started",
              state: { ...downloadedState, status: "installing" },
            };
          }
          const unsaved = editorStore.getState().getUnsavedFileSummaries();
          return {
            kind: "needs_confirmation",
            activeTurns: 0,
            pendingApprovals: 0,
            unsavedFiles: unsaved.length,
            summary: {
              shuttingDown: false,
              activeTurns: [],
              pendingInteractions: [],
              unsavedFiles: unsaved,
              activeGitDeliveries: [],
              activeCompactions: [],
            },
          };
        },
      },
    });
    useUpdaterStore.setState({ state: downloadedState, dialogOpen: true });

    const gate = await useUpdaterStore
      .getState()
      .installUpdateAndRestart(false, { editorStore });
    expect(gate.kind).toBe("needs_confirmation");
    if (gate.kind === "needs_confirmation") {
      expect(gate.unsavedFiles).toBe(2);
      expect(gate.summary.unsavedFiles.map((f) => f.worktreePath)).toEqual([
        null,
        "/wt/a/pamu",
      ]);
    }

    const updateAbort = await useUpdaterStore
      .getState()
      .saveAllAndInstallUpdate({ editorStore });
    expect(updateAbort.kind).toBe("aborted");
    expect(confirmedInstalls).toBe(0);
    // Active thread switched from `th-wt-a` back to `th-main` where the conflicting main-root tab lives!
    expect(useNavigationStore.getState().activeThreadId).toBe("th-main");

    // 3. Discard & restart clears BOTH main and worktree dirty buffers and proceeds cleanly.
    useUpdaterStore.setState({ state: downloadedState, dialogOpen: true });
    const updateDiscard = await useUpdaterStore
      .getState()
      .discardUnsavedAndInstallUpdate({ editorStore });
    expect(updateDiscard.kind).toBe("started");
    expect(confirmedInstalls).toBe(1);
    expect(editorStore.getState().getUnsavedFileSummaries()).toEqual([]);
  });
});
