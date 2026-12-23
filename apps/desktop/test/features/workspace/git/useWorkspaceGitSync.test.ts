/**
 * Unit tests for the headless Git workspace sync controller (`createWorkspaceGitSyncController`).
 * Verifies workspaceId binding, idempotent `start()`, `.git` watcher filtering, window focus &
 * Agent turn metadata refreshes, `workspaceId: null` teardown, and mid-start disposal safety.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { GitChangedEvent, GitStatusSnapshot } from "@pamu/contracts";
import { createToastCapture } from "#test/support/toastCapture";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { MAX_CACHED_GIT_DIFFS } from "@/features/workspace/git/gitModel";
import {
  createSerializedGitWatcher,
  createWorkspaceGitSyncController,
} from "@/features/workspace/git/useWorkspaceGitSync";
import { createWorkspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import { createWorkspaceWriteLeaseStore } from "@/features/workspace/git/writeLeaseStore";
import { createExecutionRootTarget } from "@/lib/executionRoot";
import { appToast } from "@/state";

afterEach(() => {
  resetTestTransports();
  appToast.dismissAll();
});

// Builds a minimal Git status snapshot fixture for sync controller tests.
function makeSnapshot(
  workspaceId: string,
  writeLeaseBusy = false,
): GitStatusSnapshot {
  return {
    workspaceId,
    worktreePath: null,
    executionRootKey: "",
    summary: {
      available: true,
      reason: null,
      repoRoot: "/tmp/sync-repo",
      workspacePrefix: null,
      currentBranch: "main",
      detachedHead: false,
      headOid: "abc1234",
      upstreamBranch: null,
      aheadCount: 0,
      behindCount: 0,
      defaultBranch: "main",
      remotes: [],
      dirty: false,
      unstagedCount: 0,
      stagedCount: 0,
      conflictedCount: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      userName: "Tester",
      userEmail: "tester@pamu.local",
      operationInProgress: null,
      writeLeaseBusy,
    },
    unstaged: [],
    staged: [],
  };
}

describe("createWorkspaceGitSyncController", () => {
  test("binds store idempotently, starts watcher, refreshes on focus/turn/matching watcher events, and disposes cleanly", async () => {
    let statusCalls = 0;
    let leaseBusy = false;
    const watchedIds: Array<string | null> = [];
    let metadataInvalidations = 0;

    const handlers: {
      focus: (() => void) | null;
      turn: (() => void) | null;
      gitEvent: ((event: GitChangedEvent) => void) | null;
    } = { focus: null, turn: null, gitEvent: null };
    let disposedCount = 0;

    installTestTransports({
      agent: {
        getGitStatus: async (workspaceId) => {
          statusCalls += 1;
          return makeSnapshot(workspaceId, leaseBusy);
        },
        getGitDiff: async ({ path, scope }) => ({
          path,
          scope,
          patch: "",
          oldContent: null,
          newContent: null,
          isBinary: false,
          truncated: false,
          byteLength: 0,
          limitBytes: 8 * 1024 * 1024,
        }),
        stageGitFiles: async ({ workspaceId }) => makeSnapshot(workspaceId),
        unstageGitFiles: async ({ workspaceId }) => makeSnapshot(workspaceId),
      },
    });

    const writeLeaseStore = createWorkspaceWriteLeaseStore();
    const gitStore = createWorkspaceGitStore(
      MAX_CACHED_GIT_DIFFS,
      writeLeaseStore,
    );

    const controller = createWorkspaceGitSyncController({
      executionRoot: createExecutionRootTarget({
        workspaceId: "ws-sync",
        workspacePath: "/tmp/sync-repo",
      }),
      gitStore,
      watchGit: async (wsId) => {
        watchedIds.push(wsId);
      },
      externalSources: {
        subscribeWindowFocus: (listener) => {
          handlers.focus = listener;
          return () => {
            disposedCount += 1;
            handlers.focus = null;
          };
        },
        subscribeTurnMetadata: (listener) => {
          handlers.turn = listener;
          return () => {
            disposedCount += 1;
            handlers.turn = null;
          };
        },
        subscribeWatcher: async (listener) => {
          handlers.gitEvent = listener;
          return () => {
            disposedCount += 1;
            handlers.gitEvent = null;
          };
        },
      },
      onWorkspaceMetadataChanged: () => {
        metadataInvalidations += 1;
      },
    });

    await controller.start();
    // Calling start() a second time is an idempotent no-op.
    await controller.start();
    await Promise.resolve();

    expect(watchedIds).toEqual(["ws-sync"]);
    expect(statusCalls).toBe(1);

    // Events for another workspace are ignored.
    handlers.gitEvent?.({
      workspaceId: "ws-other",
      worktreePath: null,
      executionRootKey: "",
      repoRoot: "/tmp/other",
      currentBranch: "main",
      detachedHead: false,
      revision: 1,
    });
    await Promise.resolve();
    expect(statusCalls).toBe(1);
    expect(metadataInvalidations).toBe(0);

    // Matching `.git` watcher event refreshes status & invalidates workspace metadata.
    leaseBusy = true;
    handlers.gitEvent?.({
      workspaceId: "ws-sync",
      worktreePath: null,
      executionRootKey: "",
      repoRoot: "/tmp/sync-repo",
      currentBranch: "main",
      detachedHead: false,
      revision: 2,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(statusCalls).toBe(2);
    expect(metadataInvalidations).toBe(1);
    expect(writeLeaseStore.getState().writeLeaseBusy).toBe(true);

    // Window focus refreshes status silently without redundant workspace query invalidation.
    leaseBusy = false;
    handlers.focus?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(statusCalls).toBe(3);
    expect(metadataInvalidations).toBe(1);
    expect(writeLeaseStore.getState().writeLeaseBusy).toBe(false);

    // Agent turn metadata transition refreshes both Git status and workspace metadata.
    handlers.turn?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(statusCalls).toBe(4);
    expect(metadataInvalidations).toBe(2);

    controller.dispose();
    expect(disposedCount).toBe(3);
  });

  test("handles workspaceId: null teardown without attaching external listeners and disposes mid-start safely", async () => {
    const watchedIds: Array<string | null> = [];
    let subscribedExternal = false;

    installTestTransports({
      agent: {
        getGitStatus: async (workspaceId) => makeSnapshot(workspaceId),
        getGitDiff: async ({ path, scope }) => ({
          path,
          scope,
          patch: "",
          oldContent: null,
          newContent: null,
          isBinary: false,
          truncated: false,
          byteLength: 0,
          limitBytes: 8 * 1024 * 1024,
        }),
        stageGitFiles: async ({ workspaceId }) => makeSnapshot(workspaceId),
        unstageGitFiles: async ({ workspaceId }) => makeSnapshot(workspaceId),
      },
    });
    const gitStore = createWorkspaceGitStore();

    const watcher = createSerializedGitWatcher(async (wsId) => {
      watchedIds.push(wsId);
    });
    const nullController = createWorkspaceGitSyncController({
      executionRoot: null,
      gitStore,
      watchCoordinator: watcher,
      externalSources: {
        subscribeWindowFocus: () => {
          subscribedExternal = true;
          return () => {};
        },
        subscribeTurnMetadata: () => {
          subscribedExternal = true;
          return () => {};
        },
        subscribeWatcher: async () => {
          subscribedExternal = true;
          return () => {};
        },
      },
    });

    await nullController.start();
    await watcher.whenIdle();
    expect(watchedIds).toEqual([null]);
    expect(gitStore.getState().workspaceId).toBeNull();
    expect(subscribedExternal).toBe(false);
    nullController.dispose();

    // Disposing mid-start cleanly disposes a late-resolving watcher subscription.
    let resolveWatch!: (dispose: () => void) => void;
    let lateDisposed = false;
    const raceController = createWorkspaceGitSyncController({
      executionRoot: createExecutionRootTarget({
        workspaceId: "ws-race",
        workspacePath: "/tmp/race",
      }),
      gitStore,
      watchGit: async () => {},
      externalSources: {
        subscribeWindowFocus: () => () => {},
        subscribeTurnMetadata: () => () => {},
        subscribeWatcher: () =>
          new Promise<() => void>((resolve) => {
            resolveWatch = resolve;
          }),
      },
    });
    const startPromise = raceController.start();
    raceController.dispose();
    resolveWatch(() => {
      lateDisposed = true;
    });
    await startPromise;
    expect(lateDisposed).toBe(true);
  });

  test("surfaces gitWatchFailed toast when watchGit rejects on an active execution root", async () => {
    installTestTransports({
      agent: {
        getGitStatus: async (workspaceId) => makeSnapshot(workspaceId),
        getGitDiff: async ({ path, scope }) => ({
          path,
          scope,
          patch: "",
          oldContent: null,
          newContent: null,
          isBinary: false,
          truncated: false,
          byteLength: 0,
          limitBytes: 8 * 1024 * 1024,
        }),
        stageGitFiles: async ({ workspaceId }) => makeSnapshot(workspaceId),
        unstageGitFiles: async ({ workspaceId }) => makeSnapshot(workspaceId),
      },
    });
    const gitStore = createWorkspaceGitStore();

    const controller = createWorkspaceGitSyncController({
      executionRoot: createExecutionRootTarget({
        workspaceId: "ws-watch-err",
        workspacePath: "/tmp/watch-err",
      }),
      gitStore,
      watchGit: async () => {
        throw new Error("");
      },
      externalSources: {
        subscribeWindowFocus: () => () => {},
        subscribeTurnMetadata: () => () => {},
        subscribeWatcher: async () => () => {},
      },
    });

    const toast = createToastCapture();
    try {
      await controller.start();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(toast.latestErrorKey()).toBe("errors.gitWatchFailed");
    } finally {
      toast.dispose();
      controller.dispose();
    }
  });

  test("serializes StrictMode double-mount and delayed A -> B root switching via Mutex + watchSeq and settles unmount cleanly on (null, null)", async () => {
    let inFlight = 0;
    let maxConcurrent = 0;
    const completedTargets: Array<{
      workspaceId: string | null;
      worktreePath: string | null;
    }> = [];
    const deferredByKey = new Map<string, Array<() => void>>();

    const watchGit = (
      workspaceId: string | null,
      worktreePath?: string | null,
    ): Promise<void> => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      const normalizedWorktree = worktreePath ?? null;
      const key = `${workspaceId ?? "null"}::${normalizedWorktree ?? "null"}`;
      return new Promise<void>((resolve) => {
        const finish = () => {
          inFlight -= 1;
          completedTargets.push({
            workspaceId,
            worktreePath: normalizedWorktree,
          });
          resolve();
        };
        if (workspaceId === "ws-root-a") {
          const queue = deferredByKey.get(key) ?? [];
          queue.push(finish);
          deferredByKey.set(key, queue);
          return;
        }
        queueMicrotask(finish);
      });
    };

    installTestTransports({
      agent: {
        getGitStatus: async (workspaceId) => makeSnapshot(workspaceId),
      },
    });

    const watcher = createSerializedGitWatcher(watchGit);
    const gitStore = createWorkspaceGitStore();
    const externalSources = {
      subscribeWindowFocus: () => () => {},
      subscribeTurnMetadata: () => () => {},
      subscribeWatcher: async () => () => {},
    };
    const rootA = createExecutionRootTarget({
      workspaceId: "ws-root-a",
      workspacePath: "/repos/root-a",
    });
    const rootB = createExecutionRootTarget({
      workspaceId: "ws-root-b",
      workspacePath: "/repos/root-b",
      worktreePath: "/repos/root-b-wt",
    });

    // 1. React StrictMode double-mount: mount A -> simulated unmount (null, null) -> remount A.
    const mount1 = createWorkspaceGitSyncController({
      executionRoot: rootA,
      gitStore,
      watchCoordinator: watcher,
      externalSources,
    });
    await mount1.start();
    mount1.dispose();
    const strictModeTeardown = watcher.requestWatch(null);
    const mount2 = createWorkspaceGitSyncController({
      executionRoot: rootA,
      gitStore,
      watchCoordinator: watcher,
      externalSources,
    });
    await mount2.start();

    // 2. While root A's delayed IPC is still pending, user switches rapidly from root A -> root B.
    mount2.dispose();
    const controllerB = createWorkspaceGitSyncController({
      executionRoot: rootB,
      gitStore,
      watchCoordinator: watcher,
      externalSources,
    });
    await controllerB.start();

    // Release delayed root A IPC; Mutex ensures zero overlap and watchSeq drops superseded transitions so backend lands on root B.
    const pendingRootA = deferredByKey.get("ws-root-a::null") ?? [];
    expect(pendingRootA).toHaveLength(1);
    pendingRootA.shift()?.();
    await strictModeTeardown;
    await watcher.whenIdle();

    expect(maxConcurrent).toBe(1);
    expect(completedTargets[completedTargets.length - 1]).toEqual({
      workspaceId: "ws-root-b",
      worktreePath: "/repos/root-b-wt",
    });

    // 3. Final unmount settles backend watcher cleanly on (null, null).
    controllerB.dispose();
    await watcher.requestWatch(null);
    await watcher.whenIdle();

    expect(maxConcurrent).toBe(1);
    expect(completedTargets[completedTargets.length - 1]).toEqual({
      workspaceId: null,
      worktreePath: null,
    });
  });
});
