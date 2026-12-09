/**
 * Tests for auto-updater unsaved-buffer interception:
 * - Intercepting "Restart & install update" when unsaved buffers exist (zero active turns & with active turns)
 * - Covering Save all & restart, Discard unsaved & restart, and Return to editing
 * - Safe abort on CAS conflict / write error during Save all & restart: never installs, closes update dialog,
 *   opens right Files pane, and jumps directly to the offending tab
 * - `UpdateStatusDialogBody` unsaved-file summary & 3-button footer in zh-CN and en-US
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type DesktopUpdateState,
  type UnsavedFileBufferSummary,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceFilePreview,
  type WorkspaceFileWriteResult,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { Dialog } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { UpdateStatusDialogBody } from "@/features/updater/UpdateStatusDialog";
import {
  type PendingUpdateInstallConfirmation,
  useUpdaterStore,
} from "@/features/updater/updaterStore";
import {
  createWorkspaceFileEditorStore,
  useWorkspaceFileEditorStore,
} from "@/features/workspace-pane/file-editor/fileEditorStore";
import i18n from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { useLayoutStore, useNavigationStore, useNoticeStore } from "@/state";
import {
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";
import { resetUpdaterStoreForTesting } from "./resetUpdaterStore";

// Builds a baseline DesktopUpdateState snapshot for updater unsaved-guard tests.
function makeUpdateState(
  overrides: Partial<DesktopUpdateState> = {},
): DesktopUpdateState {
  return {
    status: "downloaded",
    currentVersion: "0.1.0",
    availableVersion: "0.2.0",
    downloadedVersion: "0.2.0",
    releaseNotes: "- File editor & unsaved guard",
    releaseDate: "2026-11-28T00:00:00Z",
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
    ...overrides,
  };
}

// Builds a deterministic editable text file preview.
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

// Seeds a dirty edited file inside an editor store instance.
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

// Renders a React element under I18nextProvider, TooltipProvider, and Dialog root in the target locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(
        TooltipProvider,
        { delay: 0 },
        createElement(Dialog, { open: true }, node),
      ),
    ),
  );
}

afterEach(() => {
  resetTestTransports();
  resetUpdaterStoreForTesting();
  useWorkspaceFileEditorStore.getState().resetForTests();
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

describe("useUpdaterStore unsaved-buffer restart guard", () => {
  test("intercepts restart when unsaved buffers exist and covers Return to editing, Save all & restart, and Discard & restart", async () => {
    const written: string[] = [];
    const installCalls: boolean[] = [];
    const downloadedState = makeUpdateState({ status: "downloaded" });
    const installingState = makeUpdateState({ status: "installing" });
    useUpdaterStore.setState({ state: downloadedState, dialogOpen: true });

    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "orig\n"),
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

    await seedDirtyFile(
      editorStore,
      "ws-1",
      "Pamu",
      "src/index.ts",
      "edited\n",
    );

    installTestTransports({
      shell: {
        syncUnsavedBuffers: async () => {},
        installUpdateAndRestart: async (options) => {
          const confirmed = options?.confirmed === true;
          installCalls.push(confirmed);
          if (!confirmed) {
            return {
              kind: "needs_confirmation",
              activeTurns: 0,
              pendingApprovals: 0,
              unsavedFiles: 1,
              summary: {
                shuttingDown: false,
                activeTurns: [],
                pendingInteractions: [],
                unsavedFiles: editorStore.getState().getUnsavedFileSummaries(),
                activeGitDeliveries: [],
                activeCompactions: [],
              },
            };
          }
          return { kind: "started", state: installingState };
        },
      },
    });

    // 1. Clicking Restart & install intercepts before restarting.
    const first = await useUpdaterStore
      .getState()
      .installUpdateAndRestart(false, { editorStore });
    expect(first.kind).toBe("needs_confirmation");
    expect(
      useUpdaterStore.getState().pendingInstallConfirmation?.unsavedFiles,
    ).toBe(1);
    expect(
      useUpdaterStore
        .getState()
        .pendingInstallConfirmation?.summary.unsavedFiles.map(
          (f) => f.relativePath,
        ),
    ).toEqual(["src/index.ts"]);

    // 2. Return to editing dismisses confirmation and closes update dialog without installing.
    useUpdaterStore.getState().returnToEditing();
    expect(useUpdaterStore.getState().pendingInstallConfirmation).toBeNull();
    expect(useUpdaterStore.getState().dialogOpen).toBe(false);
    expect(installCalls).toEqual([false]);

    // 3. Re-request and choose Save all & restart -> writes dirty file, then installs with confirmed=true.
    useUpdaterStore.setState({ dialogOpen: true });
    await useUpdaterStore
      .getState()
      .installUpdateAndRestart(false, { editorStore });
    const saveOutcome = await useUpdaterStore
      .getState()
      .saveAllAndInstallUpdate({ editorStore });
    expect(saveOutcome.kind).toBe("started");
    expect(written).toEqual(["src/index.ts"]);
    expect(installCalls).toEqual([false, false, true]);
    expect(useUpdaterStore.getState().state.status).toBe("installing");

    // 4. Discard & restart discards dirty file without writing and installs with confirmed=true.
    useUpdaterStore.setState({
      state: downloadedState,
      dialogOpen: true,
      pendingInstallConfirmation: null,
    });
    editorStore
      .getState()
      .updateDraftContent(
        buildExecutionRootKey("ws-1", null),
        "src/index.ts",
        "discard me\n",
      );
    await useUpdaterStore
      .getState()
      .installUpdateAndRestart(false, { editorStore });
    const discardOutcome = await useUpdaterStore
      .getState()
      .discardUnsavedAndInstallUpdate({ editorStore });
    expect(discardOutcome.kind).toBe("started");
    expect(written).toEqual(["src/index.ts"]);
    expect(editorStore.getState().getUnsavedFileSummaries()).toEqual([]);
  });

  test("aborts update restart on batch-save write error or CAS conflict, closes update modal, and jumps to offending tab", async () => {
    const installConfirmedCalls: boolean[] = [];
    const downloadedState = makeUpdateState({ status: "downloaded" });
    useUpdaterStore.setState({ state: downloadedState, dialogOpen: true });

    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "orig\n"),
      writeWorkspaceFile: async (
        request,
      ): Promise<WorkspaceFileWriteResult> => {
        if (request.relativePath === "src/fail.ts") {
          throw new Error("Disk read-only");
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

    installTestTransports({
      shell: {
        syncUnsavedBuffers: async () => {},
        installUpdateAndRestart: async (options) => {
          installConfirmedCalls.push(Boolean(options?.confirmed));
          return {
            kind: "started",
            state: makeUpdateState({ status: "installing" }),
          };
        },
      },
    });

    useNavigationStore.setState({ activeWorkspaceId: "ws-1" });
    useLayoutStore.setState({
      sidePaneOpen: false,
      sidePaneTab: "changes",
    });
    await seedDirtyFile(editorStore, "ws-1", "Pamu", "src/fail.ts", "new\n");

    const outcome = await useUpdaterStore
      .getState()
      .saveAllAndInstallUpdate({ editorStore });

    const root1 = buildExecutionRootKey("ws-1", null);
    expect(outcome.kind).toBe("aborted");
    if (outcome.kind === "aborted") {
      expect(outcome.failedTab).toMatchObject({
        workspaceId: "ws-1",
        worktreePath: null,
        rootKey: root1,
        relativePath: "src/fail.ts",
      });
      expect(outcome.outcome.kind).toBe("error");
    }
    expect(installConfirmedCalls).toEqual([]);
    expect(useUpdaterStore.getState().dialogOpen).toBe(false);
    expect(useUpdaterStore.getState().pendingInstallConfirmation).toBeNull();
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneTab).toBe("files");
    expect(editorStore.getState().byRoot[root1]?.activeTabPath).toBe(
      "src/fail.ts",
    );
    expect(
      editorStore.getState().byRoot[root1]?.tabs[0]?.saveError,
    ).not.toBeNull();
  });

  test("syncs unsaved buffers to host before install and intercepts restart when unsaved buffers exist with zero active turns", async () => {
    const downloadedState = makeUpdateState({ status: "downloaded" });
    useUpdaterStore.setState({ state: downloadedState, dialogOpen: true });

    let syncedUnsaved: UnsavedFileBufferSummary[] = [];
    installTestTransports({
      shell: {
        syncUnsavedBuffers: async (files) => {
          syncedUnsaved = files;
        },
        installUpdateAndRestart: async (options) => {
          if (!options?.confirmed && syncedUnsaved.length > 0) {
            return {
              kind: "needs_confirmation",
              activeTurns: 0,
              pendingApprovals: 0,
              unsavedFiles: syncedUnsaved.length,
              summary: {
                shuttingDown: false,
                activeTurns: [],
                pendingInteractions: [],
                unsavedFiles: syncedUnsaved,
                activeGitDeliveries: [],
                activeCompactions: [],
              },
            };
          }
          return {
            kind: "started",
            state: makeUpdateState({ status: "installing" }),
          };
        },
      },
    });

    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) =>
        makeTextPreview(relativePath, "orig\n"),
      writeWorkspaceFile: async () => {
        throw new Error("unused");
      },
    });
    await seedDirtyFile(
      editorStore,
      "ws-1",
      "Pamu",
      "src/preview.ts",
      "changed\n",
    );

    const outcome = await useUpdaterStore
      .getState()
      .installUpdateAndRestart(false, { editorStore });
    expect(syncedUnsaved).toHaveLength(1);
    expect(syncedUnsaved[0]?.relativePath).toBe("src/preview.ts");
    expect(outcome.kind).toBe("needs_confirmation");
    if (outcome.kind === "needs_confirmation") {
      expect(outcome.activeTurns).toBe(0);
      expect(outcome.pendingApprovals).toBe(0);
      expect(outcome.unsavedFiles).toBe(1);
      expect(outcome.summary.unsavedFiles[0]?.relativePath).toBe(
        "src/preview.ts",
      );
    }
  });
});

describe("UpdateStatusDialogBody unsaved files confirmation UI", () => {
  const noop = () => {};
  const noopUrl = (_url: string) => {};

  test("renders unsaved file list and 3-choice buttons in zh-CN and en-US", async () => {
    const unsaved: UnsavedFileBufferSummary[] = [
      {
        workspaceId: "ws-1",
        workspaceName: "Pamu",
        relativePath: "src/editor.ts",
        hasConflict: false,
        missingOnDisk: false,
      },
    ];
    const confirmation: PendingUpdateInstallConfirmation = {
      activeTurns: 0,
      pendingApprovals: 0,
      unsavedFiles: 1,
      summary: {
        shuttingDown: false,
        activeTurns: [],
        pendingInteractions: [],
        unsavedFiles: unsaved,
        activeGitDeliveries: [],
        activeCompactions: [],
      },
    };

    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(UpdateStatusDialogBody, {
        state: makeUpdateState(),
        actionPending: false,
        pendingInstallConfirmation: confirmation,
        onClose: noop,
        onCheckForUpdates: noop,
        onDownloadUpdate: noop,
        onRequestInstall: noop,
        onConfirmInstall: noop,
        onCancelConfirmation: noop,
        onOpenExternalUrl: noopUrl,
        onReportUpdateError: noop,
      }),
    );
    expect(zhHtml).toContain("exit-unsaved-files-section");
    expect(zhHtml).toContain("src/editor.ts");
    expect(zhHtml).toContain("全部保存并重启安装");
    expect(zhHtml).toContain("放弃未保存修改并重启安装");
    expect(zhHtml).toContain("返回编辑");

    const enHtml = await renderInLocale(
      "en-US",
      createElement(UpdateStatusDialogBody, {
        state: makeUpdateState(),
        actionPending: false,
        pendingInstallConfirmation: {
          ...confirmation,
          activeTurns: 1,
          summary: {
            ...confirmation.summary,
            activeTurns: [
              {
                threadId: "th-1",
                threadTitle: "Build updater",
                provider: "claude",
                turnId: "turn-1",
                status: "running",
                pendingRequests: 0,
              },
            ],
          },
        },
        onClose: noop,
        onCheckForUpdates: noop,
        onDownloadUpdate: noop,
        onRequestInstall: noop,
        onConfirmInstall: noop,
        onCancelConfirmation: noop,
        onOpenExternalUrl: noopUrl,
        onReportUpdateError: noop,
      }),
    );
    expect(enHtml).toContain("Build updater");
    expect(enHtml).toContain("src/editor.ts");
    expect(enHtml).toContain("Save all &amp; restart");
    expect(enHtml).toContain("Discard &amp; restart");
    expect(enHtml).toContain("Return to editing");
  });
});
