/**
 * Headless integration tests for managed worktree thread creation, progress streaming,
 * cancellation, 3-way failure recovery (retry / continue in main workspace / discard),
 * and missing-worktree rebuild recovery through the injectable `DesktopTransport` seam.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type {
  CreateThreadInput,
  RebuildThreadWorktreeResult,
  StagedAttachment,
  Thread,
  TurnAttachmentMeta,
  Workspace,
  WorktreeCreationProgressEvent,
} from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  createCommandFailure,
  createEventChannel,
  installTestTransports,
} from "#test/support/transportHarness";
import {
  homeAttachmentScope,
  useComposerAttachmentStore,
} from "@/features/threads/composer-attachments/composerAttachmentStore";
import { handoffFailedHomeSubmission } from "@/features/threads/submission/turnSubmission";
import {
  continuePendingCreationInMainWorkspace,
  executeNewWorktreeThreadLaunch,
  executePullRequestWorktreeLaunch,
  rebuildMissingThreadWorktree,
  requestCancelWorktreeCreation,
  runWorktreeBootstrap,
} from "@/features/workspace/worktree-creation/worktreeCreationFlow";
import { useWorktreeSetupConfirmStore } from "@/features/workspace/worktree-creation/worktreeSetupConfirmStore";
import i18n from "@/i18n";
import {
  appToast,
  useDraftStore,
  useNavigationStore,
  useSettingsStore,
  useWorkbenchSyncStore,
} from "@/state";

// Builds a minimal Git Workspace fixture for launch flow tests.
function makeWorkspace(): Workspace {
  return {
    id: "ws-1",
    path: "/repos/pamu",
    name: "pamu",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1_000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  };
}

// Builds a persisted Thread fixture with optional worktree overrides.
function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-wt-1",
    workspaceId: "ws-1",
    workspace: "/repos/pamu",
    worktreePath: "/data/worktrees/a1b2c3d4/pamu",
    worktreeBranch: "pamu/a1b2c3d4",
    executionRootAvailable: true,
    provider: {
      provider: "claude",
      instanceId: "claude",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "claude",
    instanceDisplayName: "Claude Code",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: null,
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
    permissionMode: "read_only",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

afterEach(() => {
  useComposerAttachmentStore.getState().resetAll();
  resetAppStateForTests();
});

describe("worktreeCreationFlow", () => {
  test("streams progress events, creates new-worktree thread, sends first turn, and selects thread", async () => {
    const progressChannel = createEventChannel<WorktreeCreationProgressEvent>();
    const capturedCreateInputs: CreateThreadInput[] = [];
    const capturedSentPrompts: string[] = [];
    const createdThread = makeThread();

    const restore = installTestTransports({
      agent: {
        onWorktreeCreationProgress: progressChannel.subscribe,
        listWorktreeCreations: async () => [],
        createThread: async (input) => {
          capturedCreateInputs.push(input);
          progressChannel.emit({
            record: {
              operationId: "op-1",
              workspaceId: "ws-1",
              phase: "creating",
              startRef: "main",
              branchName: "feat/my-wt",
              worktreePath: "/data/worktrees/a1b2c3d4/pamu",
              executionPath: "/data/worktrees/a1b2c3d4/pamu",
              bootstrap: null,
              output: "Preparing worktree (new branch 'feat/my-wt')\n",
              failureCode: null,
              errorDetail: null,
              startedAt: 100,
              updatedAt: 200,
            },
          });
          return { thread: createdThread, worktreeBootstrap: null };
        },
        sendTurn: async (params) => {
          capturedSentPrompts.push(params.input.prompt);
        },
      },
      shell: {
        updateDesktopSettings: async (patch) => ({ ...patch }) as never,
      },
    });

    const queryClient = new QueryClient();
    const seenOutputs: string[] = [];
    const seenPhases: string[] = [];

    try {
      const outcome = await executeNewWorktreeThreadLaunch({
        operationId: "op-1",
        workspace: makeWorkspace(),
        startRef: "main",
        branchName: "feat/my-wt",
        promptText: "Build worktree UI",
        richDraft: null,
        hasDraft: true,
        execution: {
          instanceId: "claude",
          permissionMode: "read_only",
          modelId: null,
          reasoningEffort: null,
        },
        attachments: [],
        references: [],
        onProgress: (record) => seenOutputs.push(record.output),
        onPhaseChange: (phase) => seenPhases.push(phase),
        queryClient,
      });

      expect(outcome.status).toBe("completed");
      expect(capturedCreateInputs[0]?.worktreeStrategy).toEqual({
        mode: "new_worktree",
        operationId: "op-1",
        startRef: "main",
        branchName: "feat/my-wt",
      });
      expect(seenOutputs).toEqual([
        "Preparing worktree (new branch 'feat/my-wt')\n",
      ]);
      expect(seenPhases).toEqual(["starting_session"]);
      expect(capturedSentPrompts[0]).toBe("Build worktree UI");
      expect(useNavigationStore.getState().activeThreadId).toBe("thread-wt-1");
      // Subscription must be cleaned up after completion.
      expect(progressChannel.listenerCount()).toBe(0);
    } finally {
      restore();
    }
  });

  test("returns structured failure with Pamu Error ID on timeout/failure and supports cancellation", async () => {
    await i18n.changeLanguage("en-US");
    const progressChannel = createEventChannel<WorktreeCreationProgressEvent>();
    const cancelledOps: string[] = [];

    const restore = installTestTransports({
      agent: {
        onWorktreeCreationProgress: progressChannel.subscribe,
        cancelWorktreeCreation: async (opId) => {
          cancelledOps.push(opId);
          return true;
        },
        createThread: async () => {
          throw createCommandFailure(
            "worktree_create_timeout",
            "timed out",
            "ERR-WT-TIMEOUT-01",
          );
        },
      },
    });

    try {
      const cancelOk = await requestCancelWorktreeCreation("op-cancel-1");
      expect(cancelOk).toBe(true);
      expect(cancelledOps).toEqual(["op-cancel-1"]);

      const outcome = await executeNewWorktreeThreadLaunch({
        operationId: "op-timeout",
        workspace: makeWorkspace(),
        startRef: null,
        branchName: null,
        promptText: "Run task",
        richDraft: null,
        hasDraft: true,
        execution: {
          instanceId: "claude",
          permissionMode: "read_only",
          modelId: null,
          reasoningEffort: null,
        },
        attachments: [],
        references: [],
        onProgress: () => {},
        onPhaseChange: () => {},
        queryClient: new QueryClient(),
      });

      expect(outcome.status).toBe("failed");
      if (outcome.status !== "completed") {
        expect(outcome.failureCode).toBe("worktree_create_timeout");
        expect(outcome.errorId).toBe("ERR-WT-TIMEOUT-01");
        expect(outcome.errorMessage).toContain("120 seconds");
      }
      expect(progressChannel.listenerCount()).toBe(0);
    } finally {
      restore();
    }
  });

  test("continues in main workspace root cleanly when recovering from failed worktree creation", async () => {
    const capturedStrategies: unknown[] = [];
    const sentThreadIds: string[] = [];
    const mainThread = makeThread({
      id: "thread-main-1",
      worktreePath: null,
      worktreeBranch: null,
    });

    const restore = installTestTransports({
      agent: {
        createThread: async (input) => {
          capturedStrategies.push(input.worktreeStrategy);
          return { thread: mainThread, worktreeBootstrap: null };
        },
        sendTurn: async (params) => {
          sentThreadIds.push(params.threadId);
        },
      },
      shell: {
        updateDesktopSettings: async (patch) => ({ ...patch }) as never,
      },
    });

    try {
      const outcome = await continuePendingCreationInMainWorkspace({
        workspace: makeWorkspace(),
        promptText: "Continue locally",
        richDraft: null,
        hasDraft: true,
        execution: {
          instanceId: "claude",
          permissionMode: "read_only",
          modelId: null,
          reasoningEffort: null,
        },
        attachments: [],
        references: [],
        queryClient: new QueryClient(),
      });

      expect(outcome.status).toBe("completed");
      expect(capturedStrategies[0]).toEqual({ mode: "workspace_root" });
      expect(sentThreadIds[0]).toBe("thread-main-1");
      expect(useNavigationStore.getState().activeThreadId).toBe(
        "thread-main-1",
      );
    } finally {
      restore();
    }
  });

  test("hands off draft and send error to the created thread if first turn fails after worktree creation", async () => {
    const progressChannel = createEventChannel<WorktreeCreationProgressEvent>();
    const createdThread = makeThread({ id: "thread-wt-handoff" });

    const restore = installTestTransports({
      agent: {
        onWorktreeCreationProgress: progressChannel.subscribe,
        listWorktreeCreations: async () => [],
        createThread: async () => ({
          thread: createdThread,
          worktreeBootstrap: null,
        }),
        sendTurn: async () => {
          throw createCommandFailure(
            "connection_unavailable",
            "offline",
            "ERR-CONN-1",
          );
        },
      },
    });

    try {
      const outcome = await executeNewWorktreeThreadLaunch({
        operationId: "op-handoff",
        workspace: makeWorkspace(),
        startRef: null,
        branchName: null,
        promptText: "Keep my prompt",
        richDraft: null,
        hasDraft: true,
        execution: {
          instanceId: "claude",
          permissionMode: "read_only",
          modelId: null,
          reasoningEffort: null,
        },
        attachments: [],
        references: [],
        onProgress: () => {},
        onPhaseChange: () => {},
        queryClient: new QueryClient(),
      });

      // Thread creation succeeded and navigated; turn error was handed off to thread draft store.
      expect(outcome.status).toBe("completed");
      expect(useNavigationStore.getState().activeThreadId).toBe(
        "thread-wt-handoff",
      );
      expect(useDraftStore.getState().threadDrafts["thread-wt-handoff"]).toBe(
        "Keep my prompt",
      );
      expect(
        useDraftStore.getState().threadSendErrors["thread-wt-handoff"],
      ).toContain("ERR-CONN-1");
    } finally {
      restore();
    }
  });

  test("rebuilds missing worktree from branch on success and returns localized error with Pamu Error ID on failure", async () => {
    await i18n.changeLanguage("en-US");
    const rebuiltThread = makeThread({
      id: "thread-rebuild-1",
      worktreePath: "/data/worktrees/99999999/pamu",
      worktreeBranch: "pamu/a1b2c3d4",
      executionRootAvailable: true,
    });
    const rebuildResult: RebuildThreadWorktreeResult = {
      thread: rebuiltThread,
      worktree: {
        workspaceId: "ws-1",
        path: "/data/worktrees/99999999/pamu",
        executionPath: "/data/worktrees/99999999/pamu",
        executionRootKey: "/data/worktrees/99999999/pamu",
        bucket: "99999999",
        repoName: "pamu",
        branch: "pamu/a1b2c3d4",
        headOid: "abcdef123456",
        mergeBase: "main",
        health: "ready",
        locked: false,
        lockReason: null,
        prunable: false,
        prunableReason: null,
        hasSubmodules: false,
        mergedIntoTarget: false,
        dirty: null,
        probePending: false,
        threads: [],
        activeOperationId: null,
        terminalCount: 0,
      },
      bootstrap: {
        copiedIncludeFiles: [],
        skippedIncludeFilesCount: 0,
        truncatedByFileLimit: false,
        truncatedByByteLimit: false,
        setupHook: null,
        setupDiagnostic: null,
      },
    };

    let shouldFail = false;
    const restore = installTestTransports({
      agent: {
        rebuildThreadWorktree: async () => {
          if (shouldFail) {
            throw createCommandFailure(
              "worktree_branch_not_found",
              "branch missing",
              "ERR-REBUILD-404",
            );
          }
          return rebuildResult;
        },
      },
    });

    try {
      const ok = await rebuildMissingThreadWorktree("thread-rebuild-1", {
        queryClient: new QueryClient(),
      });
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.result.thread.executionRootAvailable).toBe(true);
        expect(ok.result.thread.worktreePath).toBe(
          "/data/worktrees/99999999/pamu",
        );
      }

      shouldFail = true;
      const err = await rebuildMissingThreadWorktree("thread-rebuild-1", {
        queryClient: new QueryClient(),
      });
      expect(err.ok).toBe(false);
      if (!err.ok) {
        expect(err.failureCode).toBe("worktree_branch_not_found");
        expect(err.errorId).toBe("ERR-REBUILD-404");
        expect(err.errorMessage).toContain("ERR-REBUILD-404");
      }
    } finally {
      restore();
    }
  });

  test("preserves Home attachments for lossless thread handoff on first-turn failure and clears only after sendTurn succeeds", async () => {
    const progressChannel = createEventChannel<WorktreeCreationProgressEvent>();
    const createdThread = makeThread({ id: "thread-wt-attach-handoff" });
    let shouldFailSend = true;

    const restore = installTestTransports({
      agent: {
        onWorktreeCreationProgress: progressChannel.subscribe,
        listWorktreeCreations: async () => [],
        createThread: async () => ({
          thread: createdThread,
          worktreeBootstrap: null,
        }),
        sendTurn: async () => {
          if (shouldFailSend) {
            throw createCommandFailure(
              "connection_unavailable",
              "offline",
              "ERR-CONN-ATTACH",
            );
          }
        },
        stageAttachment: async ({ input, stagingId }) =>
          ({
            id: stagingId ?? "staged-1",
            fileName: input.kind === "localFile" ? "spec.pdf" : "file.txt",
            mimeType: "application/pdf",
            sizeBytes: 2048,
            source: input.source ?? "picker",
            thumbnailDataUrl: null,
          }) satisfies StagedAttachment,
        cancelStagedAttachment: async () => {},
      },
      shell: {
        updateDesktopSettings: async (patch) => ({ ...patch }) as never,
      },
    });

    const wsScope = homeAttachmentScope(makeWorkspace().id);
    const otherWsScope = homeAttachmentScope("ws-other");
    const flushAsync = () => new Promise<void>((r) => setTimeout(r, 20));
    try {
      const store = useComposerAttachmentStore.getState();
      store.enqueueLocalPaths(wsScope, ["/tmp/spec.pdf"], "picker");
      store.enqueueLocalPaths(otherWsScope, ["/tmp/other.pdf"], "picker");
      await flushAsync();
      const stagedHome =
        useComposerAttachmentStore.getState().scopes[wsScope] ?? [];
      expect(stagedHome).toHaveLength(1);
      const metas: TurnAttachmentMeta[] = stagedHome.map((item) => ({
        id: item.stagedId || item.id,
        fileName: item.fileName,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        source: item.source,
        delivery: "inline_pdf",
        claimedPath: null,
        thumbnailDataUrl: item.thumbnailDataUrl,
      }));

      let clearedDraftCalls = 0;
      let clearedAttachmentCalls = 0;
      await executeNewWorktreeThreadLaunch({
        operationId: "op-attach-fail",
        workspace: makeWorkspace(),
        startRef: null,
        branchName: null,
        promptText: "Send with attachment",
        richDraft: null,
        hasDraft: true,
        execution: {
          instanceId: "claude",
          permissionMode: "read_only",
          modelId: null,
          reasoningEffort: null,
        },
        attachments: metas,
        references: [],
        onProgress: () => {},
        onPhaseChange: () => {},
        onThreadCreatedAndCleared: () => {
          clearedDraftCalls += 1;
        },
        onFirstTurnSucceeded: (_thread, hasAttachments) => {
          if (hasAttachments) {
            clearedAttachmentCalls += 1;
            useComposerAttachmentStore
              .getState()
              .clearScope(wsScope, { cancelRemote: false });
          }
        },
        onHandoffFailedSubmission: handoffFailedHomeSubmission,
        queryClient: new QueryClient(),
      });

      expect(clearedDraftCalls).toBe(1);
      expect(clearedAttachmentCalls).toBe(0);
      expect(
        useComposerAttachmentStore.getState().scopes[wsScope],
      ).toBeUndefined();
      expect(
        useComposerAttachmentStore.getState().scopes[otherWsScope],
      ).toHaveLength(1);
      expect(
        useComposerAttachmentStore.getState().scopes[createdThread.id],
      ).toHaveLength(1);
      expect(
        useComposerAttachmentStore.getState().scopes[createdThread.id]?.[0]
          ?.fileName,
      ).toBe("spec.pdf");

      // Succeeding first turn triggers onFirstTurnSucceeded to clear only that workspace's Home attachments.
      shouldFailSend = false;
      useComposerAttachmentStore.getState().resetAll();
      useComposerAttachmentStore
        .getState()
        .enqueueLocalPaths(wsScope, ["/tmp/spec.pdf"], "picker");
      useComposerAttachmentStore
        .getState()
        .enqueueLocalPaths(otherWsScope, ["/tmp/other.pdf"], "picker");
      await flushAsync();
      await continuePendingCreationInMainWorkspace({
        workspace: makeWorkspace(),
        promptText: "Send succeeded",
        richDraft: null,
        hasDraft: true,
        execution: {
          instanceId: "claude",
          permissionMode: "read_only",
          modelId: null,
          reasoningEffort: null,
        },
        attachments: metas,
        references: [],
        onFirstTurnSucceeded: (_thread, hasAttachments) => {
          if (hasAttachments) {
            clearedAttachmentCalls += 1;
            useComposerAttachmentStore
              .getState()
              .clearScope(wsScope, { cancelRemote: false });
          }
        },
        onHandoffFailedSubmission: handoffFailedHomeSubmission,
        queryClient: new QueryClient(),
      });
      expect(clearedAttachmentCalls).toBe(1);
      expect(
        useComposerAttachmentStore.getState().scopes[wsScope],
      ).toBeUndefined();
      expect(
        useComposerAttachmentStore.getState().scopes[otherWsScope],
      ).toHaveLength(1);
    } finally {
      restore();
    }
  });

  test("prompts once for Worktree Setup, persists auto_run_worktree_setup when checked, and auto-runs when enabled", async () => {
    const savedPreferences: Array<{
      workspaceId: string;
      autoRunWorktreeSetup: boolean;
    }> = [];
    const restore = installTestTransports({
      agent: {
        setWorkspaceAutoRunWorktreeSetup: async (params) => {
          savedPreferences.push(params);
          return {
            ...makeWorkspace(),
            autoRunWorktreeSetup: params.autoRunWorktreeSetup,
          };
        },
        startWorktreeSetup: async (req) => ({
          terminal: {
            terminalId: "term-setup-1",
            workspaceId: req.workspaceId,
            worktreePath: req.worktreePath,
            executionRootKey: req.worktreePath,
            cwd: req.worktreePath,
            shell: "/bin/sh",
            label: req.label ?? "Worktree Setup",
            status: "running",
            exitCode: null,
            exitSignal: null,
            pid: 1234,
            error: null,
            cols: 100,
            rows: 30,
            createdAt: 100,
            updatedAt: 100,
          },
          command: "bun install",
        }),
        waitWorktreeSetup: async (terminalId) => ({
          terminalId,
          status: "exited",
          exitCode: 0,
          exitSignal: null,
          cancelled: false,
        }),
      },
    });
    const baseBootstrap = {
      copiedIncludeFiles: [],
      skippedIncludeFilesCount: 0,
      truncatedByFileLimit: false,
      truncatedByByteLimit: false,
      setupDiagnostic: null,
    };

    try {
      // 1. First encounter (autoRunEnabled = false) opens confirmation dialog; checking auto-run saves preference and runs Setup PTY.
      const firstRun = runWorktreeBootstrap({
        workspaceId: "ws-1",
        workspaceName: makeWorkspace().name,
        worktreePath: "/data/worktrees/a1b2c3d4/pamu",
        bootstrap: {
          ...baseBootstrap,
          setupHook: { command: "bun install", autoRunEnabled: false },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(useWorktreeSetupConfirmStore.getState().pending?.command).toBe(
        "bun install",
      );
      useWorktreeSetupConfirmStore
        .getState()
        .respond({ run: true, rememberAutoRun: true });
      const firstOutcome = await firstRun;
      expect(firstOutcome.outcome).toBe("completed");
      expect(savedPreferences).toEqual([
        { workspaceId: "ws-1", autoRunWorktreeSetup: true },
      ]);
      expect(
        useWorkbenchSyncStore.getState().pendingTerminalSessionAdoption?.session
          .terminalId,
      ).toBe("term-setup-1");

      // 2. Subsequent Worktree with autoRunEnabled = true runs immediately without prompting.
      const adopted =
        useWorkbenchSyncStore.getState().pendingTerminalSessionAdoption;
      if (!adopted) throw new Error("expected pending terminal adoption");
      useWorkbenchSyncStore
        .getState()
        .consumePendingTerminalSessionAdoption(adopted.seq);
      const secondOutcome = await runWorktreeBootstrap({
        workspaceId: "ws-1",
        workspaceName: makeWorkspace().name,
        worktreePath: "/data/worktrees/a1b2c3d4/pamu",
        bootstrap: {
          ...baseBootstrap,
          setupHook: {
            command: "bun install && bun run build",
            autoRunEnabled: true,
          },
        },
      });
      expect(secondOutcome.outcome).toBe("completed");
      expect(useWorktreeSetupConfirmStore.getState().pending).toBeNull();
      expect(
        useWorkbenchSyncStore.getState().pendingTerminalSessionAdoption?.session
          .terminalId,
      ).toBe("term-setup-1");
    } finally {
      restore();
    }
  });

  test("useWorktreeSetupConfirmStore queues concurrent confirmation prompts in FIFO order", async () => {
    const store = useWorktreeSetupConfirmStore.getState();
    store.reset();
    const first = store.requestConfirmation({
      workspaceId: "ws-1",
      workspaceName: "repo-a",
      command: "npm ci",
    });
    const second = store.requestConfirmation({
      workspaceId: "ws-2",
      workspaceName: "repo-b",
      command: "pnpm install",
    });

    expect(useWorktreeSetupConfirmStore.getState().pending?.command).toBe(
      "npm ci",
    );
    useWorktreeSetupConfirmStore
      .getState()
      .respond({ run: true, rememberAutoRun: false });
    expect(await first).toEqual({ run: true, rememberAutoRun: false });

    expect(useWorktreeSetupConfirmStore.getState().pending?.command).toBe(
      "pnpm install",
    );
    useWorktreeSetupConfirmStore
      .getState()
      .respond({ run: false, rememberAutoRun: false });
    expect(await second).toEqual({ run: false, rememberAutoRun: false });
    expect(useWorktreeSetupConfirmStore.getState().pending).toBeNull();
  });

  test("consumes worktreeBootstrap directly without listWorktreeCreations, surfaces notices, supports skip-wait, and keeps draft on setup failure", async () => {
    let listCreationsCalls = 0;
    const sentPrompts: string[] = [];
    const seenPhases: string[] = [];
    const infoMessages: string[] = [];
    const { appToast } = await import("@/state");
    const infoSpy = (await import("bun:test"))
      .spyOn(appToast, "info")
      .mockImplementation((msg) => {
        infoMessages.push(String(msg));
        return "toast-info";
      });
    const errorSpy = (await import("bun:test"))
      .spyOn(appToast, "error")
      .mockImplementation(() => "toast-err");
    const progressChannel = createEventChannel<WorktreeCreationProgressEvent>();

    let resolveWait!: (res: {
      terminalId: string;
      status: "exited";
      exitCode: number | null;
      exitSignal: string | null;
      cancelled: boolean;
    }) => void;
    let shouldFailSetup = false;

    const restore = installTestTransports({
      agent: {
        onWorktreeCreationProgress: progressChannel.subscribe,
        listWorktreeCreations: async () => {
          listCreationsCalls += 1;
          return [];
        },
        createThread: async () => ({
          thread: makeThread({
            id: shouldFailSetup ? "th-setup-fail" : "th-setup-skip",
          }),
          worktreeBootstrap: {
            copiedIncludeFiles: [".env"],
            skippedIncludeFilesCount: 2,
            truncatedByFileLimit: true,
            truncatedByByteLimit: false,
            setupHook: { command: "bun install", autoRunEnabled: true },
            setupDiagnostic: {
              code: "invalid_json",
              message: "bad json",
            },
          },
        }),
        startWorktreeSetup: async (req) => ({
          terminal: {
            terminalId: "term-setup-race",
            workspaceId: req.workspaceId,
            worktreePath: req.worktreePath,
            executionRootKey: req.worktreePath,
            cwd: req.worktreePath,
            shell: "/bin/sh",
            label: req.label ?? "Worktree Setup",
            status: "running",
            exitCode: null,
            exitSignal: null,
            pid: 99,
            error: null,
            cols: 80,
            rows: 24,
            createdAt: 1,
            updatedAt: 1,
          },
          command: "bun install",
        }),
        waitWorktreeSetup: () =>
          shouldFailSetup
            ? Promise.resolve({
                terminalId: "term-setup-race",
                status: "exited",
                exitCode: 1,
                exitSignal: null,
                cancelled: false,
              })
            : new Promise((resolve) => {
                resolveWait = resolve;
              }),
        sendTurn: async (params) => {
          sentPrompts.push(params.input.prompt);
        },
      },
      shell: {
        updateDesktopSettings: async () => useSettingsStore.getState().settings,
      },
    });

    try {
      let triggerSkip!: () => void;
      const skipWaitSignal = new Promise<void>((resolve) => {
        triggerSkip = resolve;
      });
      const skipLaunch = executeNewWorktreeThreadLaunch({
        operationId: "op-skip",
        workspace: makeWorkspace(),
        startRef: null,
        branchName: null,
        promptText: "Start after skip",
        richDraft: null,
        hasDraft: true,
        execution: {
          instanceId: "claude",
          permissionMode: "read_only",
          modelId: null,
          reasoningEffort: null,
        },
        attachments: [],
        references: [],
        skipWaitSignal,
        onProgress: () => {},
        onPhaseChange: (phase) => seenPhases.push(phase),
        onSetupStarted: () => triggerSkip(),
        queryClient: new QueryClient(),
      });

      const skipOutcome = await skipLaunch;
      expect(skipOutcome.status).toBe("completed");
      expect(listCreationsCalls).toBe(0);
      expect(seenPhases).toEqual(["running_setup", "starting_session"]);
      expect(sentPrompts).toEqual(["Start after skip"]);
      expect(infoMessages.length).toBeGreaterThanOrEqual(3);
      resolveWait({
        terminalId: "term-setup-race",
        status: "exited",
        exitCode: 0,
        exitSignal: null,
        cancelled: false,
      });

      // Failed setup must NOT fire sendTurn; prompt stays in the created thread draft.
      shouldFailSetup = true;
      sentPrompts.length = 0;
      const failOutcome = await executeNewWorktreeThreadLaunch({
        operationId: "op-fail",
        workspace: makeWorkspace(),
        startRef: null,
        branchName: null,
        promptText: "Preserve on fail",
        richDraft: null,
        hasDraft: true,
        execution: {
          instanceId: "claude",
          permissionMode: "read_only",
          modelId: null,
          reasoningEffort: null,
        },
        attachments: [],
        references: [],
        onProgress: () => {},
        onPhaseChange: () => {},
        queryClient: new QueryClient(),
      });
      expect(failOutcome.status).toBe("completed");
      expect(sentPrompts).toEqual([]);
      expect(useNavigationStore.getState().activeThreadId).toBe(
        "th-setup-fail",
      );
      expect(useDraftStore.getState().threadDrafts["th-setup-fail"]).toBe(
        "Preserve on fail",
      );

      // Failed setup invokes onHandoffFailedSubmission when provided so attachments/quotes move cleanly.
      const handedOff: Array<{
        threadId: string;
        hasAttachments: boolean;
        prompt: string;
      }> = [];
      const failWithHandoff = await executeNewWorktreeThreadLaunch({
        operationId: "op-fail-handoff",
        workspace: makeWorkspace(),
        startRef: null,
        branchName: null,
        promptText: "Keep attachments on fail",
        richDraft: null,
        hasDraft: true,
        execution: {
          instanceId: "claude",
          permissionMode: "read_only",
          modelId: null,
          reasoningEffort: null,
        },
        attachments: [
          {
            id: "att-1",
            fileName: "a.txt",
            mimeType: "text/plain",
            sizeBytes: 10,
            source: "picker",
            delivery: "path_reference",
            claimedPath: null,
            thumbnailDataUrl: null,
          },
        ],
        references: [],
        onProgress: () => {},
        onPhaseChange: () => {},
        onHandoffFailedSubmission: (payload) => {
          handedOff.push({
            threadId: payload.threadId,
            hasAttachments: payload.hasAttachments,
            prompt: payload.submission.prompt,
          });
        },
        queryClient: new QueryClient(),
      });
      expect(failWithHandoff).toMatchObject({ status: "completed" });
      expect(handedOff).toEqual([
        {
          threadId: "th-setup-fail",
          hasAttachments: true,
          prompt: "Keep attachments on fail",
        },
      ]);
    } finally {
      infoSpy.mockRestore();
      errorSpy.mockRestore();
      restore();
    }
  });

  test("executePullRequestWorktreeLaunch checks out PR, notifies collision rename, preloads links, and handles cancellation", async () => {
    await i18n.changeLanguage("en-US");
    const progressChannel = createEventChannel<WorktreeCreationProgressEvent>();
    const infoSpy = spyOn(appToast, "info");
    const linkedThread = makeThread({
      id: "thread-pr-42",
      worktreePath: "/data/worktrees/deadbeef/pamu",
      worktreeBranch: "pamu/pr-42-deadbeef",
    });
    const loadedLinkThreads: string[] = [];

    const restore = installTestTransports({
      agent: {
        onWorktreeCreationProgress: progressChannel.subscribe,
        checkoutPullRequestWorktree: async (req) => {
          if (req.reference === "#999") {
            throw createCommandFailure(
              "worktree_create_cancelled",
              "cancelled",
              "ERR-PR-CANCEL",
            );
          }
          return {
            operationId: req.operationId ?? "op-pr-42",
            pullRequest: {
              forgeKind: "github",
              host: "github.com",
              repositoryKey: "org/repo",
              number: 42,
              title: "Fix fork checkout",
              url: "https://github.com/org/repo/pull/42",
              state: "open",
              isDraft: false,
              headBranch: "main",
              headOwner: "alice",
              baseBranch: "main",
              authorLogin: "alice",
              reviewDecision: "none",
              mergeability: "mergeable",
              mergeStateStatus: "CLEAN",
              reviewers: [],
              checks: [],
              checksState: "none",
              additions: 10,
              deletions: 2,
              changedFiles: 1,
              updatedAt: "2026-12-04T10:00:00Z",
              fetchedAt: 100,
            },
            worktree: {
              workspaceId: "ws-1",
              path: "/data/worktrees/deadbeef/pamu",
              executionPath: "/data/worktrees/deadbeef/pamu",
              executionRootKey: "/data/worktrees/deadbeef/pamu",
              bucket: "deadbeef",
              repoName: "pamu",
              branch: "pamu/pr-42-deadbeef",
              headOid: "abcdef1234567890",
              mergeBase: "main",
              health: "ready",
              locked: false,
              lockReason: null,
              prunable: false,
              prunableReason: null,
              hasSubmodules: false,
              mergedIntoTarget: false,
              dirty: null,
              probePending: false,
              threads: [],
              activeOperationId: null,
              terminalCount: 0,
            },
            bootstrap: {
              copiedIncludeFiles: [],
              skippedIncludeFilesCount: 0,
              truncatedByFileLimit: false,
              truncatedByByteLimit: false,
              setupHook: null,
              setupDiagnostic: null,
            },
            branchRenamedOnCollision: true,
            thread: linkedThread,
            threadLink: {
              threadId: linkedThread.id,
              host: "github.com",
              repositoryKey: "org/repo",
              prNumber: 42,
              url: "https://github.com/org/repo/pull/42",
              title: "Fix fork checkout",
              state: "open",
              headBranch: "main",
              baseBranch: "main",
              reviewDecision: "none",
              checksState: "none",
              mergeability: "mergeable",
              source: "linked",
              linkedAt: 100,
              updatedAt: 100,
            },
          };
        },
        listThreadPullRequests: async (threadId) => {
          loadedLinkThreads.push(threadId);
          return [];
        },
      },
    });

    try {
      const okOutcome = await executePullRequestWorktreeLaunch({
        operationId: "op-pr-42",
        workspace: makeWorkspace(),
        prReference: "#42",
        promptText: "",
        richDraft: null,
        hasDraft: false,
        execution: {
          instanceId: "claude",
          permissionMode: "read_only",
          modelId: null,
          reasoningEffort: null,
        },
        attachments: [],
        references: [],
        onProgress: () => {},
        onPhaseChange: () => {},
        queryClient: new QueryClient(),
      });
      expect(okOutcome).toEqual({ status: "completed", thread: linkedThread });
      expect(useNavigationStore.getState().activeThreadId).toBe("thread-pr-42");
      expect(loadedLinkThreads).toEqual(["thread-pr-42"]);
      expect(
        infoSpy.mock.calls.some(([msg]) =>
          String(msg).includes("pamu/pr-42-deadbeef"),
        ),
      ).toBe(true);

      const cancelledOutcome = await executePullRequestWorktreeLaunch({
        operationId: "op-pr-cancel",
        workspace: makeWorkspace(),
        prReference: "#999",
        promptText: "",
        richDraft: null,
        hasDraft: false,
        execution: {
          instanceId: "claude",
          permissionMode: "read_only",
          modelId: null,
          reasoningEffort: null,
        },
        attachments: [],
        references: [],
        onProgress: () => {},
        onPhaseChange: () => {},
        queryClient: new QueryClient(),
      });
      expect(cancelledOutcome.status).toBe("cancelled");
      expect(progressChannel.listenerCount()).toBe(0);
    } finally {
      infoSpy.mockRestore();
      restore();
    }
  });

  test("never hijacks the active thread or view when the user navigates away before worktree creation finishes", async () => {
    const progressChannel = createEventChannel<WorktreeCreationProgressEvent>();
    const gate: { release: (() => void) | null; entered: (() => void) | null } =
      { release: null, entered: null };
    const createEntered = new Promise<void>((resolve) => {
      gate.entered = resolve;
    });
    const sentPrompts: string[] = [];
    const createdThread = makeThread({
      id: "thread-wt-bg",
      worktreeBranch: "feat/bg-worktree",
    });

    const restore = installTestTransports({
      agent: {
        onWorktreeCreationProgress: progressChannel.subscribe,
        listWorktreeCreations: async () => [],
        createThread: async () => {
          gate.entered?.();
          await new Promise<void>((resolve) => {
            gate.release = resolve;
          });
          return { thread: createdThread, worktreeBootstrap: null };
        },
        sendTurn: async (params) => {
          sentPrompts.push(params.input.prompt);
        },
      },
      shell: {
        updateDesktopSettings: async (patch) => ({ ...patch }) as never,
      },
    });

    // User begins worktree creation from Home on ws-1.
    useNavigationStore.getState().selectWorkspace("ws-1");
    useNavigationStore.getState().selectThread(null, "ws-1");
    const launchPromise = executeNewWorktreeThreadLaunch({
      operationId: "op-bg-1",
      workspace: makeWorkspace(),
      startRef: "main",
      branchName: "feat/bg-worktree",
      promptText: "Background worktree task",
      richDraft: null,
      hasDraft: true,
      execution: {
        instanceId: "claude",
        permissionMode: "read_only",
        modelId: null,
        reasoningEffort: null,
      },
      attachments: [],
      references: [],
      onProgress: () => {},
      onPhaseChange: () => {},
      queryClient: new QueryClient(),
    });

    // While creation is still running, user switches to another active thread.
    await createEntered;
    useNavigationStore.getState().selectThread("thread-existing-42", "ws-1");
    gate.release?.();

    try {
      const outcome = await launchPromise;
      expect(outcome.status).toBe("completed");
      // First turn is still dispatched onto the new thread, but activeThreadId is NEVER hijacked.
      expect(sentPrompts).toEqual(["Background worktree task"]);
      expect(useNavigationStore.getState().activeThreadId).toBe(
        "thread-existing-42",
      );
      expect(useNavigationStore.getState().activeView).toBe("home");
    } finally {
      restore();
    }
  });
});
