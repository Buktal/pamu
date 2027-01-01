/**
 * End-to-end frontend cross-feature wiring tests for workspace checkpoints.
 * Verifies the complete UI data and action loop across:
 * `TurnCheckpointCard` -> `checkpointRestoreDialogStore` -> `CheckpointRestoreDialogBody` ->
 * `previewCheckpointRestore` -> inline `<CodeView type="diff" />` inspection -> selective safe
 * restore -> real-time workbench sync (`fileEditorStore` clean reload / missing transition /
 * preserved dirty tab + `workspaceGitStore` refresh + file-tree directory notification) ->
 * thread projection `turnCheckpointUpdated` (`partially_restored`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  CheckpointDiffRequest,
  CheckpointDiffResult,
  CheckpointRestorePreview,
  GitStatusSnapshot,
  PreviewCheckpointRestoreRequest,
  RestoreCheckpointRequest,
  RestoreCheckpointResult,
  StreamMessage,
  ThreadSnapshot,
  TurnCheckpointSummary,
  WorkspaceFilePreview,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  resetAppStateForTests,
  startShellLifecycleForTests,
} from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import { CommandFailure } from "@/agent/errors";
import { createThreadProjectionStore } from "@/agent/projection";
import { Dialog } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  CheckpointRestoreDialogBody,
  checkpointRestoreDialogStore,
  createCheckpointRestoreDialogStore,
  openCheckpointRestoreDialog,
  TurnCheckpointCard,
} from "@/features/threads/checkpoints";
import { useWorkspaceFilePreviewStore } from "@/features/workspace/file-preview";
import { workspaceFileSyncStore } from "@/features/workspace/file-preview/workspaceFileSync";
import { workspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import i18n from "@/i18n";
import { createExecutionRootTarget } from "@/lib/executionRoot";
import { isBlockingModalOpen } from "@/state";

const EXEC_ROOT = "/repos/pamu-demo";
const ROOT_KEY = "ws-1::main";
const THREAD_ID = "thread-cp-wiring";
const TURN_ID = "turn-cp-1";

const CONFLICT_RESTORE_PATCH = [
  "diff --git a/src/ext-conflict.ts b/src/ext-conflict.ts",
  "index 3333333..1111111 100644",
  "--- a/src/ext-conflict.ts",
  "+++ b/src/ext-conflict.ts",
  "@@ -1,1 +1,1 @@",
  "-export const mode = 'external-v2';",
  "+export const mode = 'before-turn';",
  "",
].join("\n");

const CONFLICT_TURN_PATCH = [
  "diff --git a/src/ext-conflict.ts b/src/ext-conflict.ts",
  "index 1111111..2222222 100644",
  "--- a/src/ext-conflict.ts",
  "+++ b/src/ext-conflict.ts",
  "@@ -1,1 +1,1 @@",
  "-export const mode = 'before-turn';",
  "+export const mode = 'agent-v1';",
  "",
].join("\n");

// Builds a text WorkspaceFilePreview fixture for editor synchronization checks.
function makeTextPreview(
  relativePath: string,
  content: string,
  _revision: string,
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
    contentSha256: `sha256-${relativePath}-${_revision}`,
    modifiedUnixMs: 1_700_000_000_000,
    editable: true,
  };
}

// Builds a TurnCheckpointSummary fixture for timeline card and projection assertions.
function makeCheckpointSummary(
  status: TurnCheckpointSummary["status"],
  restoredAt: number | null = null,
): TurnCheckpointSummary {
  return {
    turnId: TURN_ID,
    status,
    executionRoot: EXEC_ROOT,
    files: [
      {
        path: "src/clean.ts",
        oldPath: null,
        kind: "modified",
        additions: 3,
        deletions: 1,
        isBinary: false,
        beforeBlob: "b-clean",
        afterBlob: "a-clean",
      },
      {
        path: "src/created.ts",
        oldPath: null,
        kind: "added",
        additions: 5,
        deletions: 0,
        isBinary: false,
        beforeBlob: null,
        afterBlob: "a-created",
      },
      {
        path: "src/ext-conflict.ts",
        oldPath: null,
        kind: "modified",
        additions: 1,
        deletions: 1,
        isBinary: false,
        beforeBlob: "b-ext",
        afterBlob: "a-ext",
      },
      {
        path: "src/secondary-conflict.ts",
        oldPath: null,
        kind: "modified",
        additions: 2,
        deletions: 0,
        isBinary: false,
        beforeBlob: "b-dirty",
        afterBlob: "a-dirty",
      },
    ],
    fileCount: 4,
    additionCount: 11,
    deletionCount: 2,
    filesTruncated: false,
    headChanged: false,
    concurrentSiblingTurn: false,
    errorCode: null,
    errorMessage: null,
    restoredAt,
    updatedAt: restoredAt ?? 2_000,
  };
}

// Builds a ThreadSnapshot fixture carrying the turn checkpoint.
function makeSnapshot(
  seq: number,
  checkpoint: TurnCheckpointSummary,
): ThreadSnapshot {
  return {
    thread: {
      id: THREAD_ID,
      workspaceId: "ws-1",
      workspace: EXEC_ROOT,
      worktreePath: null,
      worktreeBranch: null,
      executionRootAvailable: true,
      provider: {
        provider: "claude",
        instanceId: "claude",
        executablePath: null,
        serverUrl: null,
      },
      instanceId: "claude",
      instanceDisplayName: "Claude Code",
      instanceAccentColor: "orange",
      instanceDeleted: false,
      title: "Checkpoint Wiring Thread",
      isTitleLocked: false,
      nativeSessionId: null,
      forkedFromThreadId: null,
      forkedFromTurnId: null,
      forkedFromTurnOrdinal: null,
      importSourceProviderId: null,
      isImportHistoryTruncated: false,
      importedAt: null,
      contextUsage: null,
      isContextUsagePending: false,
      permissionMode: "auto_edit",
      modelId: null,
      reasoningEffort: null,
      pinnedAt: null,
      archivedAt: null,
      createdAt: 1_000,
      updatedAt: 1_000 + seq,
    },
    seq,
    turns: [
      {
        id: TURN_ID,
        kind: "standard",
        ordinal: 1,
        instanceId: null,
        provider: null,
        modelId: null,
        prompt: "Update files",
        response: "Updated files",
        status: "completed",
        permissionMode: "auto_edit",
        attachments: [],
        references: [],
        error: null,
        items: [],
        failure: null,
        checkpoint,
        startedAt: 1_000,
        completedAt: 1_500,
        skills: [],
      },
    ],
    requests: [],
    plan: null,
    capabilities: null,
    notices: [],
    olderCursor: null,
    hasMoreHistory: false,
    totalTurnCount: 1,
    compactionStarting: false,
    queuedFollowups: [],
    followupPauseReason: null,
    pendingImmediateFollowupId: null,
  };
}

// Builds a GitStatusSnapshot fixture listing current unstaged paths.
function makeGitStatus(unstagedPaths: string[]): GitStatusSnapshot {
  return {
    workspaceId: "ws-1",
    worktreePath: null,
    executionRootKey: EXEC_ROOT,
    summary: {
      available: true,
      reason: null,
      repoRoot: EXEC_ROOT,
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
      totalAdditions: unstagedPaths.length,
      totalDeletions: 0,
      userName: "Pamu",
      userEmail: "pamu@local",
      operationInProgress: null,
      preparedCommitMessage: null,
      headCommitMessage: null,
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

// Creates controllable stream handlers emitting initial snapshot and deltas via DesktopTransport.
function createFakeProjectionStream(initial: ThreadSnapshot) {
  let listener: ((message: StreamMessage) => void) | null = null;
  let latest = initial;

  return {
    async subscribeThread(
      _threadId: string,
      onMessage: (message: StreamMessage) => void,
    ) {
      listener = onMessage;
      onMessage({ type: "snapshot", snapshot: latest });
      return {
        subscriptionId: "sub-1",
        async unsubscribe() {
          listener = null;
        },
      };
    },
    async fetchThreadSnapshot() {
      return latest;
    },
    push(message: StreamMessage) {
      if (message.type === "snapshot") {
        latest = message.snapshot;
      }
      listener?.(message);
    },
  };
}

// Renders a React element inside `I18nextProvider` and `TooltipProvider` to static HTML.
async function renderWithProviders(
  locale: "zh-CN" | "en-US",
  element: React.ReactElement,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(TooltipProvider, { delay: 0 }, element),
    ),
  );
}

afterEach(async () => {
  checkpointRestoreDialogStore.getState().reset();
  useWorkspaceFilePreviewStore.setState({ byRoot: {}, activeRootKey: null });
  workspaceGitStore.getState().reset();
  workspaceFileSyncStore.setState({ tree: null, refresh: null });
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

describe("Cross-feature Checkpoint UI wiring", () => {
  test("executes TurnCheckpointCard -> RestoreDialog preview & inline CodeView diff -> selective safe restore -> preview/Git sync -> partially_restored card", async () => {
    // 1. Seed simulated workspace disk, preview store, Git store, and thread projection stream.
    const disk = new Map<string, WorkspaceFilePreview | "deleted">([
      [
        "src/clean.ts",
        makeTextPreview("src/clean.ts", "export const v = 'agent';\n", "rev-a"),
      ],
      [
        "src/created.ts",
        makeTextPreview(
          "src/created.ts",
          "export const created = true;\n",
          "rev-c",
        ),
      ],
      [
        "src/secondary-conflict.ts",
        makeTextPreview(
          "src/secondary-conflict.ts",
          "export const d = 'agent';\n",
          "rev-d",
        ),
      ],
    ]);

    let gitRefreshCount = 0;
    startShellLifecycleForTests();
    let currentUnstaged = [
      "src/clean.ts",
      "src/created.ts",
      "src/ext-conflict.ts",
      "src/secondary-conflict.ts",
    ];
    const initialCheckpoint = makeCheckpointSummary("ready");
    const fakeProj = createFakeProjectionStream(
      makeSnapshot(1, initialCheckpoint),
    );
    const previewRequests: PreviewCheckpointRestoreRequest[] = [];
    const diffRequests: CheckpointDiffRequest[] = [];
    const restoreRequests: RestoreCheckpointRequest[] = [];
    const notifiedTreeDirs: string[][] = [];
    const unsubscribeTreeEvents = workspaceFileSyncStore.subscribe(
      (state, prev) => {
        if (
          state.refresh &&
          state.refresh !== prev.refresh &&
          state.refresh.rootKey === ROOT_KEY &&
          state.refresh.relativeDirs
        ) {
          notifiedTreeDirs.push([...state.refresh.relativeDirs]);
        }
      },
    );

    const restoreTransport = installTestTransports({
      agent: {
        readWorkspaceFilePreview: async ({ relativePath }) => {
          const entry = disk.get(relativePath);
          if (!entry || entry === "deleted") {
            throw new CommandFailure({
              code: "workspace_entry_not_found",
              errorId: "PAMU-ERR-NF",
              message: "File deleted on disk",
            });
          }
          return entry;
        },
        getGitStatus: async () => {
          gitRefreshCount += 1;
          return makeGitStatus(currentUnstaged);
        },
        getGitDiff: async () => {
          throw new Error("Unused");
        },
        stageGitFiles: async () => makeGitStatus(currentUnstaged),
        unstageGitFiles: async () => makeGitStatus(currentUnstaged),
        subscribeThread: fakeProj.subscribeThread,
        fetchThreadSnapshot: fakeProj.fetchThreadSnapshot,
        previewCheckpointRestore: async (req) => {
          previewRequests.push(req);
          const preview: CheckpointRestorePreview = {
            threadId: req.threadId,
            turnId: req.turnId,
            scope: req.scope ?? "turn",
            executionRoot: EXEC_ROOT,
            includedTurnIds: [TURN_ID],
            files: [
              {
                path: "src/clean.ts",
                oldPath: null,
                kind: "modified",
                classification: "safe",
                defaultSelected: true,
                additions: 3,
                deletions: 1,
                isBinary: false,
                reason: null,
                sourceTurnId: TURN_ID,
              },
              {
                path: "src/created.ts",
                oldPath: null,
                kind: "added",
                classification: "safe",
                defaultSelected: true,
                additions: 5,
                deletions: 0,
                isBinary: false,
                reason: null,
                sourceTurnId: TURN_ID,
              },
              {
                path: "src/ext-conflict.ts",
                oldPath: null,
                kind: "modified",
                classification: "external_modified",
                defaultSelected: false,
                additions: 1,
                deletions: 1,
                isBinary: false,
                reason: "modified_on_disk",
                sourceTurnId: TURN_ID,
              },
              {
                path: "src/secondary-conflict.ts",
                oldPath: null,
                kind: "modified",
                classification: "external_modified",
                defaultSelected: false,
                additions: 2,
                deletions: 0,
                isBinary: false,
                reason: "modified_on_disk",
                sourceTurnId: TURN_ID,
              },
            ],
            safeCount: 2,
            externalModifiedCount: 2,
            unavailableCount: 0,
            canApply: true,
            blockedReason: null,
            otherActiveThreadCount: 0,
          };
          return preview;
        },
        getCheckpointDiff: async (req): Promise<CheckpointDiffResult> => {
          diffRequests.push(req);
          const diff =
            req.mode === "restore_preview"
              ? CONFLICT_RESTORE_PATCH
              : CONFLICT_TURN_PATCH;
          return {
            threadId: req.threadId,
            turnId: req.turnId,
            mode: req.mode,
            path: req.path ?? null,
            diff,
            truncated: false,
            totalBytes: diff.length,
          };
        },
        restoreCheckpoint: async (req): Promise<RestoreCheckpointResult> => {
          restoreRequests.push(req);
          // Simulate backend restoring only the confirmed safe subset on disk.
          disk.set(
            "src/clean.ts",
            makeTextPreview(
              "src/clean.ts",
              "export const v = 'before-turn';\n",
              "rev-before",
            ),
          );
          disk.set("src/created.ts", "deleted");
          currentUnstaged = [
            "src/ext-conflict.ts",
            "src/secondary-conflict.ts",
          ];

          // Simulate backend broadcasting `turnCheckpointUpdated` (`partially_restored`).
          fakeProj.push({
            type: "event",
            seq: 2,
            change: {
              type: "turnCheckpointUpdated",
              turnId: TURN_ID,
              checkpoint: makeCheckpointSummary("partially_restored", 3_000),
            },
          });

          return {
            txId: "tx-selective-1",
            threadId: req.threadId,
            turnId: req.turnId,
            scope: req.scope ?? "turn",
            status: "partially_restored",
            restoredPaths: [...req.selectedPaths],
            skippedPaths: ["src/ext-conflict.ts", "src/secondary-conflict.ts"],
            restoredAt: 3_000,
          };
        },
      },
      shell: {},
    });

    const projectionStore = createThreadProjectionStore();
    const dialogStore = createCheckpointRestoreDialogStore();

    try {
      for (const relPath of [
        "src/clean.ts",
        "src/created.ts",
        "src/secondary-conflict.ts",
      ]) {
        await useWorkspaceFilePreviewStore.getState().openFileTab({
          ...createExecutionRootTarget({
            workspaceId: "ws-1",
            workspacePath: EXEC_ROOT,
            executionPath: EXEC_ROOT,
          }),
          relativePath: relPath,
        });
      }

      await workspaceGitStore.getState().bindExecutionRoot({
        workspaceId: "ws-1",
        worktreePath: null,
        rootKey: ROOT_KEY,
        executionRootKey: EXEC_ROOT,
      });
      expect(gitRefreshCount).toBe(1);

      // 2. Wire thread projection store with an initial `ready` checkpoint turn.
      await projectionStore.getState().activateThread(THREAD_ID);

      // Render `TurnCheckpointCard` before restore -> Restore button is enabled and card shows ready state.
      const readyCardHtml = await renderWithProviders(
        "en-US",
        createElement(TurnCheckpointCard, {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          turnStatus: "completed",
          checkpoint:
            projectionStore.getState().projections[THREAD_ID]?.snapshot
              ?.turns[0]?.checkpoint,
          restoreContext: {
            activeTurnStatus: null,
            hasPendingInteraction: false,
            workspaceMissing: false,
            worktreeMissing: false,
          },
        }),
      );
      expect(readyCardHtml).toContain('data-checkpoint-status="ready"');
      expect(readyCardHtml).toContain(
        'data-testid="turn-checkpoint-restore-button"',
      );
      expect(readyCardHtml).not.toContain(
        'data-testid="turn-checkpoint-restore-disabled-trigger"',
      );

      // Verify `openCheckpointRestoreDialog` opens the singleton store cleanly without duplicating OverlayModalScope.
      expect(isBlockingModalOpen()).toBe(false);
      openCheckpointRestoreDialog({
        threadId: THREAD_ID,
        turnId: TURN_ID,
        checkpoint: initialCheckpoint,
        executionRoot: EXEC_ROOT,
      });
      expect(checkpointRestoreDialogStore.getState().open).toBe(true);
      expect(isBlockingModalOpen()).toBe(false);
      checkpointRestoreDialogStore.getState().closeDialog();
      expect(checkpointRestoreDialogStore.getState().open).toBe(false);

      // 4. Open restore dialog store, load preview (collecting dirty paths from `fileEditorStore`),
      //    and inspect the external conflict file with inline `<CodeView type="diff" />`.
      dialogStore.getState().openDialog({
        threadId: THREAD_ID,
        turnId: TURN_ID,
        checkpoint: initialCheckpoint,
        executionRoot: EXEC_ROOT,
      });
      const preview = await dialogStore.getState().loadPreview();
      expect(preview?.safeCount).toBe(2);
      expect(preview?.externalModifiedCount).toBe(2);
      expect([...dialogStore.getState().selectedPaths]).toEqual([
        "src/clean.ts",
        "src/created.ts",
      ]);

      // Expand inline diff on `src/ext-conflict.ts` in both `restore_preview` and `turn` modes.
      await dialogStore
        .getState()
        .toggleExpandedDiffPath("src/ext-conflict.ts");
      expect(diffRequests).toHaveLength(1);
      expect(diffRequests[0]?.mode).toBe("restore_preview");

      const stateWithDiff = dialogStore.getState();
      const dialogHtml = await renderWithProviders(
        "en-US",
        createElement(
          Dialog,
          { open: true },
          createElement(CheckpointRestoreDialogBody, {
            scope: stateWithDiff.request?.scope ?? "turn",
            cumulativeAvailable: false,
            preview: stateWithDiff.preview,
            previewLoading: stateWithDiff.previewLoading,
            previewError: stateWithDiff.previewError,
            selectedPaths: stateWithDiff.selectedPaths,
            confirmOverwriteConflicts: stateWithDiff.confirmOverwriteConflicts,
            submitting: stateWithDiff.submitting,
            submitError: stateWithDiff.submitError,
            toctouRefreshed: stateWithDiff.toctouRefreshed,
            expandedDiffPath: stateWithDiff.expandedDiffPath,
            inlineDiffMode: stateWithDiff.inlineDiffMode,
            inlineDiffCache: stateWithDiff.inlineDiffCache,
            inlineDiffLoading: stateWithDiff.inlineDiffLoading,
            inlineDiffError: stateWithDiff.inlineDiffError,
            onScopeChange: () => {},
            onRetryPreview: () => {},
            onToggleFile: () => {},
            onSetAllSafeSelected: () => {},
            onConfirmOverwriteChange: () => {},
            onToggleExpandedDiff: () => {},
            onInlineDiffModeChange: () => {},
            onRetryInlineDiff: () => {},
            onSubmit: () => {},
            onCancel: () => {},
          }),
        ),
      );
      expect(dialogHtml).toContain(
        'data-testid="checkpoint-restore-group-safe"',
      );
      expect(dialogHtml).toContain(
        'data-testid="checkpoint-restore-group-conflicts"',
      );
      expect(dialogHtml).toContain(
        'data-testid="checkpoint-restore-inline-diff"',
      );
      expect(dialogHtml).toContain("pamu-code-view-surface");
      // Conflict files remain unchecked so secondary overwrite gate is NOT rendered.
      expect(dialogHtml).not.toContain(
        'data-testid="checkpoint-restore-overwrite-gate"',
      );

      await dialogStore.getState().setInlineDiffMode("turn");
      expect(diffRequests).toHaveLength(2);
      expect(diffRequests[1]?.mode).toBe("turn");

      // 5. Submit selective safe restore (preserving conflict & dirty tab).
      const restoreResult = await dialogStore.getState().submitRestore();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(restoreResult?.status).toBe("partially_restored");
      expect(restoreRequests).toHaveLength(1);
      expect(restoreRequests[0]?.selectedPaths).toEqual([
        "src/clean.ts",
        "src/created.ts",
      ]);
      expect(restoreRequests[0]?.allowOverwriteConflicts).toBe(false);
      expect(dialogStore.getState().open).toBe(false);

      // Verify preview store: clean tab reloaded silently, created tab marked missing, conflict tab preserved!
      const tabsAfterRestore =
        useWorkspaceFilePreviewStore.getState().byRoot[ROOT_KEY]?.tabs ?? [];
      const tabByPath = new Map(
        tabsAfterRestore.map((tab) => [tab.relativePath, tab]),
      );
      expect(tabByPath.get("src/clean.ts")?.status).toMatchObject({
        kind: "ready",
        preview: { content: "export const v = 'before-turn';\n" },
      });
      expect(tabByPath.get("src/created.ts")?.status.kind).toBe("error");
      expect(tabByPath.get("src/secondary-conflict.ts")?.status).toMatchObject({
        kind: "ready",
        preview: { content: "export const d = 'agent';\n" },
      });
      // Verify `workspaceGitStore` refreshed immediately and file tree notified.
      expect(gitRefreshCount).toBe(2);
      expect(
        workspaceGitStore.getState().status?.unstaged.map((u) => u.path),
      ).toEqual(["src/ext-conflict.ts", "src/secondary-conflict.ts"]);
      expect(notifiedTreeDirs).toEqual([["src"]]);

      // Verify `TurnCheckpointCard` reflects the projected `partially_restored` status.
      const updatedCheckpoint =
        projectionStore.getState().projections[THREAD_ID]?.snapshot?.turns[0]
          ?.checkpoint;
      expect(updatedCheckpoint?.status).toBe("partially_restored");
      const partialCardHtml = await renderWithProviders(
        "en-US",
        createElement(TurnCheckpointCard, {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          turnStatus: "completed",
          checkpoint: updatedCheckpoint,
        }),
      );
      expect(partialCardHtml).toContain(
        'data-checkpoint-status="partially_restored"',
      );
      expect(partialCardHtml).toContain(
        'data-testid="turn-checkpoint-status-badge"',
      );
      expect(partialCardHtml).toContain("Partially restored");
    } finally {
      unsubscribeTreeEvents();
      restoreTransport();
      await projectionStore.getState().activateThread(null);
    }
  });
});
