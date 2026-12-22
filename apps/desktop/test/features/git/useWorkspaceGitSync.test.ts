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
import { createWorkspaceGitSyncController } from "@/features/workspace/git/useWorkspaceGitSync";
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

    const nullController = createWorkspaceGitSyncController({
      executionRoot: null,
      gitStore,
      watchGit: async (wsId) => {
        watchedIds.push(wsId);
      },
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
      await Promise.resolve();
      expect(toast.latestErrorKey()).toBe("errors.gitWatchFailed");
    } finally {
      toast.dispose();
      controller.dispose();
    }
  });
});
