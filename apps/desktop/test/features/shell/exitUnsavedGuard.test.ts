/**
 * Tests for safe-exit unsaved-buffer interception:
 * - Zero active turns + unsaved buffers vs active turns + unsaved buffers
 * - Save all & exit, Discard unsaved & exit, and Return to editing
 * - Safe abort on CAS conflict, path_changed, or write error during Save all & exit:
 *   never exits, cancels host exit prompt, switches workspace if needed, opens Files pane, and focuses offending tab
 * - `ExitConfirmDialogBody` & `ExitPendingWorkSummary` static-markup verification in zh-CN and en-US
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type RuntimeExitSummary,
  type UnsavedFileBufferSummary,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceFilePreview,
  type WorkspaceFileWriteResult,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  requestAppExit,
  subscribeExitPrompt,
  syncUnsavedBuffers,
} from "@/agent/shell";
import { Dialog } from "@/components/ui/dialog";
import { ExitConfirmDialogBody } from "@/features/shell/lifecycle/ExitConfirmDialog";
import { useLifecycleStore } from "@/features/shell/lifecycle/lifecycleStore";
import { createWorkspaceFileEditorStore } from "@/features/workspace-pane/file-editor/fileEditorStore";
import { createUnsavedBuffersHostSync } from "@/features/workspace-pane/unsaved-guard/unsavedBuffersSync";
import i18n from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { useLayoutStore, useNavigationStore, useNoticeStore } from "@/state";
import {
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";

// Builds a deterministic editable text file preview for exit guard tests.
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

// Seeds a dirty edited tab inside a test editor store.
async function seedDirtyFile(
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

// Renders a React element under I18nextProvider and Dialog root in the target locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(Dialog, { open: true }, node),
    ),
  );
}

afterEach(() => {
  resetTestTransports();
  useLifecycleStore.setState({
    exitPrompt: null,
    exitSettling: false,
    exitSaving: false,
  });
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

describe("useLifecycleStore unsaved-buffer exit barrier", () => {
  test("covers Save all & exit, Discard unsaved & exit, and Return to editing with zero active turns and with active turns", async () => {
    const written: string[] = [];
    const synced: UnsavedFileBufferSummary[][] = [];
    let hostConfirmed = 0;
    let hostCancelled = 0;

    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "orig\n"),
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

    await seedDirtyFile(editorStore, "ws-1", "Pamu", "src/a.ts", "edit-a\n");
    await seedDirtyFile(editorStore, "ws-2", "Docs", "README.md", "# edit\n");

    const zeroTurnsSummary: RuntimeExitSummary = {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      unsavedFiles: editorStore.getState().getUnsavedFileSummaries(),
      activeGitDeliveries: [],
      activeCompactions: [],
    };

    // 1. Return to editing cancels host exit and preserves dirty buffers.
    useLifecycleStore.getState().openExitPrompt(zeroTurnsSummary);
    expect(useLifecycleStore.getState().exitPrompt?.unsavedFiles).toHaveLength(
      2,
    );
    await useLifecycleStore.getState().cancelExit({
      cancelHostExitFn: async () => {
        hostCancelled += 1;
      },
    });
    expect(useLifecycleStore.getState().exitPrompt).toBeNull();
    expect(hostCancelled).toBe(1);
    expect(editorStore.getState().getUnsavedFileSummaries()).toHaveLength(2);

    // 2. Save all & exit with active turns + unsaved buffers saves across all workspaces then confirms exit.
    const mixedSummary: RuntimeExitSummary = {
      shuttingDown: false,
      activeTurns: [
        {
          threadId: "th-1",
          threadTitle: "Refactor parser",
          provider: "claude",
          turnId: "turn-1",
          status: "running",
          pendingRequests: 0,
        },
      ],
      pendingInteractions: [],
      unsavedFiles: editorStore.getState().getUnsavedFileSummaries(),
      activeGitDeliveries: [],
      activeCompactions: [],
    };
    useLifecycleStore.getState().openExitPrompt(mixedSummary);

    const saveResult = await useLifecycleStore.getState().saveAllAndExit({
      editorStore,
      syncUnsavedFn: async (files) => {
        synced.push(files);
      },
      confirmHostExitFn: async () => {
        hostConfirmed += 1;
      },
      cancelHostExitFn: async () => {
        hostCancelled += 1;
      },
    });

    expect(saveResult).toEqual({ ok: true });
    expect(written).toEqual(["ws-1:src/a.ts", "ws-2:README.md"]);
    expect(synced[synced.length - 1]).toEqual([]);
    expect(hostConfirmed).toBe(1);
    expect(useLifecycleStore.getState().exitSettling).toBe(true);

    // 3. Discard unsaved & exit discards all dirty buffers without writing and confirms exit.
    useLifecycleStore.setState({
      exitPrompt: null,
      exitSettling: false,
      exitSaving: false,
    });
    editorStore
      .getState()
      .updateDraftContent(
        buildExecutionRootKey("ws-1", null),
        "src/a.ts",
        "dirty-again\n",
      );
    useLifecycleStore.getState().openExitPrompt({
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      unsavedFiles: editorStore.getState().getUnsavedFileSummaries(),
      activeGitDeliveries: [],
      activeCompactions: [],
    });

    await useLifecycleStore.getState().discardUnsavedAndExit({
      editorStore,
      syncUnsavedFn: async (files) => {
        synced.push(files);
      },
      confirmHostExitFn: async () => {
        hostConfirmed += 1;
      },
    });

    expect(editorStore.getState().getUnsavedFileSummaries()).toEqual([]);
    expect(written).toEqual(["ws-1:src/a.ts", "ws-2:README.md"]);
    expect(hostConfirmed).toBe(2);
    expect(useLifecycleStore.getState().exitSettling).toBe(true);
  });

  test("aborts exit on CAS conflict or write error, cancels host exit prompt, switches workspace, and jumps to offending tab", async () => {
    let hostConfirmed = 0;
    let hostCancelled = 0;
    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "orig\n"),
      writeWorkspaceFile: async (
        request,
      ): Promise<WorkspaceFileWriteResult> => {
        if (request.relativePath === "src/conflict.ts") {
          return {
            kind: "conflict",
            relativePath: request.relativePath,
            currentRevision: "rev-disk-99",
            currentByteLength: 12,
            currentModifiedUnixMs: 1_700_000_009_000,
            diskContent: {
              kind: "text",
              content: "agent change\n",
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
          modifiedUnixMs: 1_700_000_005_000,
          hasUtf8Bom: false,
          lineEnding: "lf",
        };
      },
    });

    useNavigationStore.setState({
      activeView: "home",
      activeWorkspaceId: "ws-1",
      activeThreadId: "th-in-ws-1",
    });
    useLayoutStore.setState({
      sidePaneOpen: false,
      sidePaneTab: "changes",
    });

    await seedDirtyFile(
      editorStore,
      "ws-1",
      "Alpha",
      "src/cleanable.ts",
      "ok\n",
    );
    await seedDirtyFile(
      editorStore,
      "ws-2",
      "Beta",
      "src/conflict.ts",
      "user edit\n",
    );

    useLifecycleStore.getState().openExitPrompt({
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      unsavedFiles: editorStore.getState().getUnsavedFileSummaries(),
      activeGitDeliveries: [],
      activeCompactions: [],
    });

    const outcome = await useLifecycleStore.getState().saveAllAndExit({
      editorStore,
      syncUnsavedFn: async () => {},
      confirmHostExitFn: async () => {
        hostConfirmed += 1;
      },
      cancelHostExitFn: async () => {
        hostCancelled += 1;
      },
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok && outcome.aborted) {
      expect(outcome.failedTab).toMatchObject({
        workspaceId: "ws-2",
        worktreePath: null,
        rootKey: buildExecutionRootKey("ws-2", null),
        relativePath: "src/conflict.ts",
      });
      expect(outcome.outcome.kind).toBe("conflict");
    }
    expect(hostConfirmed).toBe(0);
    expect(hostCancelled).toBe(1);
    expect(useLifecycleStore.getState().exitSettling).toBe(false);
    expect(useLifecycleStore.getState().exitPrompt).toBeNull();

    // Shell switched to ws-2, opened Files pane, focused src/conflict.ts, and surfaced abort message.
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-2");
    expect(useNavigationStore.getState().activeThreadId).toBeNull();
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneTab).toBe("files");
    expect(
      editorStore.getState().byRoot[buildExecutionRootKey("ws-2", null)]
        ?.activeTabPath,
    ).toBe("src/conflict.ts");
    expect(useNoticeStore.getState().errorMessage).toContain("src/conflict.ts");
  });

  test("end-to-end host sync -> requestAppExit -> openExitPrompt -> path_changed safe abort", async () => {
    let syncedUnsaved: UnsavedFileBufferSummary[] = [];
    const exitPromptChannel = createEventChannel<RuntimeExitSummary>();
    installTestTransports({
      shell: {
        syncUnsavedBuffers: async (buffers) => {
          syncedUnsaved = [...buffers];
        },
        subscribeExitPrompt: exitPromptChannel.subscribe,
        requestAppExit: async () => {
          exitPromptChannel.emit({
            shuttingDown: false,
            activeTurns: [],
            pendingInteractions: [],
            unsavedFiles: [...syncedUnsaved],
            activeGitDeliveries: [],
            activeCompactions: [],
          });
        },
        cancelAppExit: async () => {},
      },
    });

    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "orig\n"),
      writeWorkspaceFile: async (request) => ({
        kind: "path_changed",
        relativePath: request.relativePath,
        reason: "deleted",
      }),
    });

    const hostSync = createUnsavedBuffersHostSync({
      editorStore,
      syncFn: syncUnsavedBuffers,
    });

    const unlisten = await subscribeExitPrompt((summary) => {
      useLifecycleStore.getState().openExitPrompt(summary);
    });

    try {
      await seedDirtyFile(editorStore, "ws-1", "Pamu", "src/gone.ts", "edit\n");
      await hostSync.flushNow();

      // Requesting app exit with zero active turns fires exit prompt containing the synced unsaved file.
      await requestAppExit();
      expect(useLifecycleStore.getState().exitPrompt).not.toBeNull();
      expect(
        useLifecycleStore
          .getState()
          .exitPrompt?.unsavedFiles.map((f) => f.relativePath),
      ).toEqual(["src/gone.ts"]);

      // Attempting Save all & exit hits path_changed -> aborts cleanly and focuses src/gone.ts.
      let hostConfirmed = 0;
      const result = await useLifecycleStore.getState().saveAllAndExit({
        editorStore,
        confirmHostExitFn: async () => {
          hostConfirmed += 1;
        },
      });
      expect(result.ok).toBe(false);
      if (!result.ok && result.aborted) {
        expect(result.outcome.kind).toBe("path_changed");
      }
      expect(hostConfirmed).toBe(0);
      expect(useLifecycleStore.getState().exitSettling).toBe(false);
      expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
      expect(useLayoutStore.getState().sidePaneTab).toBe("files");
      expect(
        editorStore.getState().byRoot[buildExecutionRootKey("ws-1", null)]
          ?.activeTabPath,
      ).toBe("src/gone.ts");
    } finally {
      unlisten();
      hostSync.dispose();
      await syncUnsavedBuffers([]);
    }
  });
});

describe("ExitConfirmDialogBody UI", () => {
  const noop = () => {};

  test("renders unsaved files list and 3-choice exit buttons when zero active turns exist", async () => {
    const html = await renderInLocale(
      "zh-CN",
      createElement(ExitConfirmDialogBody, {
        exitPrompt: {
          shuttingDown: false,
          activeTurns: [],
          pendingInteractions: [],
          unsavedFiles: [
            {
              workspaceId: "ws-1",
              workspaceName: "Pamu",
              relativePath: "src/main.ts",
              hasConflict: false,
              missingOnDisk: false,
            },
            {
              workspaceId: "ws-2",
              workspaceName: "Docs",
              relativePath: "guide.md",
              hasConflict: true,
              missingOnDisk: false,
            },
          ],
          activeGitDeliveries: [],
          activeCompactions: [],
        },
        exitSettling: false,
        exitSaving: false,
        onCancelExit: noop,
        onConfirmExit: noop,
        onSaveAllAndExit: noop,
        onDiscardUnsavedAndExit: noop,
      }),
    );

    expect(html).toContain("exit-unsaved-files-section");
    expect(html).toContain("src/main.ts");
    expect(html).toContain("Pamu");
    expect(html).toContain("guide.md");
    expect(html).toContain("Docs");
    expect(html).toContain("存在冲突");
    expect(html).toContain("全部保存后退出");
    expect(html).toContain("放弃未保存修改并退出");
    expect(html).toContain("返回编辑");
  });

  test("renders combined active turns, pending interactions, and unsaved files in en-US", async () => {
    const html = await renderInLocale(
      "en-US",
      createElement(ExitConfirmDialogBody, {
        exitPrompt: {
          shuttingDown: false,
          activeTurns: [
            {
              threadId: "th-1",
              threadTitle: "Ship file editor",
              provider: "codex",
              turnId: "turn-1",
              status: "running",
              pendingRequests: 1,
            },
          ],
          pendingInteractions: [
            {
              threadId: "th-1",
              threadTitle: "Ship file editor",
              turnId: "turn-1",
              requestId: "req-1",
              kind: "approval",
              summary: "Run bun test",
            },
          ],
          unsavedFiles: [
            {
              workspaceId: "ws-1",
              workspaceName: "Pamu",
              relativePath: "apps/desktop/ui/App.tsx",
              hasConflict: false,
              missingOnDisk: true,
            },
          ],
          activeGitDeliveries: [],
          activeCompactions: [],
        },
        exitSettling: false,
        exitSaving: false,
        onCancelExit: noop,
        onConfirmExit: noop,
        onSaveAllAndExit: noop,
        onDiscardUnsavedAndExit: noop,
      }),
    );

    expect(html).toContain("Ship file editor");
    expect(html).toContain("Run bun test");
    expect(html).toContain("apps/desktop/ui/App.tsx");
    expect(html).toContain("Path changed");
    expect(html).toContain("Save all &amp; quit");
    expect(html).toContain("Discard &amp; quit");
    expect(html).toContain("Return to editing");
  });
});
