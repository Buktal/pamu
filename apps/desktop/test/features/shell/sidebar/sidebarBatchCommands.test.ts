/**
 * Behavior tests for atomic batch unread clearing (`markThreadsViewed`) and
 * workspace batch thread commands (pin/unpin, archive/restore, hard delete with fallback).
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { DeleteThreadResult, Thread } from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  archiveWorkspaceThreadsBatch,
  deleteWorkspaceThreadsBatch,
  restoreWorkspaceThreadsBatch,
  setWorkspaceThreadsPinnedBatch,
  THREADS_QUERY_KEY,
} from "@/features/workspace/workspaceCommands";
import {
  resolveThreadLiveStatus,
  useNavigationStore,
  useThreadActivityStore,
} from "@/state";

function makeThread(
  id: string,
  workspaceId = "ws-1",
  overrides: Partial<Thread> = {},
): Thread {
  return {
    id,
    workspaceId,
    workspace: `/tmp/${workspaceId}`,
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "codex",
      instanceId: "codex",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "codex",
    instanceDisplayName: "Codex",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: `Chat ${id}`,
    isTitleLocked: false,
    nativeSessionId: null,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    sideChatParentThreadId: null,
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
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnMount: false },
    },
  });
}

afterEach(() => {
  resetTestTransports();
  resetAppStateForTests();
});

describe("useThreadActivityStore.markThreadsViewed", () => {
  test("clears multiple unread threads atomically while preserving running and pending-approval states", () => {
    useThreadActivityStore.setState({
      runningThreadIds: { "t-running": true },
      pendingApprovalThreadIds: { "t-approval": true },
      unreadOutcomeByThreadId: {
        "t-unread-1": "completed",
        "t-unread-2": "failed",
        "t-unread-3": "completed",
      },
      unreadOrder: ["t-unread-1", "t-unread-2", "t-unread-3"],
    });

    let notifications = 0;
    const unsub = useThreadActivityStore.subscribe(() => {
      notifications += 1;
    });

    // No-op when none of the IDs are unread (zero state updates).
    useThreadActivityStore
      .getState()
      .markThreadsViewed(["t-running", "t-idle"]);
    expect(notifications).toBe(0);

    // Atomic single update clearing multiple unread entries at once.
    useThreadActivityStore
      .getState()
      .markThreadsViewed(["t-unread-1", "t-unread-2", "t-running"]);
    expect(notifications).toBe(1);

    const state = useThreadActivityStore.getState();
    expect(resolveThreadLiveStatus(state, "t-unread-1")).toBe("idle");
    expect(resolveThreadLiveStatus(state, "t-unread-2")).toBe("idle");
    expect(resolveThreadLiveStatus(state, "t-unread-3")).toBe(
      "unread-complete",
    );
    expect(resolveThreadLiveStatus(state, "t-running")).toBe("running");
    expect(resolveThreadLiveStatus(state, "t-approval")).toBe(
      "pending-approval",
    );
    expect(state.unreadOrder).toEqual(["t-unread-3"]);

    unsub();
  });
});

describe("workspace batch thread commands", () => {
  test("pins and unpins multiple threads and reports partial failures cleanly", async () => {
    const toastCapture = createToastCapture();
    const calls: Array<{ threadId: string; pinned: boolean }> = [];
    installTestTransports({
      agent: {
        setThreadPinned: async (params) => {
          calls.push(params);
          if (params.threadId === "t-fail") {
            throw new Error("pin rejected");
          }
          return makeThread(params.threadId, "ws-1", {
            pinnedAt: params.pinned ? 5000 : null,
          });
        },
      },
    });

    const queryClient = createTestQueryClient();
    try {
      const result = await setWorkspaceThreadsPinnedBatch(
        ["t-1", "t-fail", "t-2", "t-1"],
        true,
        { queryClient },
      );
      expect(calls).toEqual([
        { threadId: "t-1", pinned: true },
        { threadId: "t-fail", pinned: true },
        { threadId: "t-2", pinned: true },
      ]);
      expect(result).toEqual({
        succeededIds: ["t-1", "t-2"],
        failedIds: ["t-fail"],
      });
      expect(toastCapture.latestError()).toBeTruthy();
    } finally {
      toastCapture.dispose();
    }
  });

  test("archives a batch of threads, advances active selection past all archived items, and supports batch restore", async () => {
    const archivedCalls: string[] = [];
    const restoredCalls: string[] = [];
    const t1 = makeThread("t-1", "ws-1", { updatedAt: 3000 });
    const t2 = makeThread("t-2", "ws-1", { updatedAt: 2000 });
    const t3 = makeThread("t-3", "ws-1", { updatedAt: 1000 });

    installTestTransports({
      agent: {
        archiveThread: async (threadId) => {
          archivedCalls.push(threadId);
          return makeThread(threadId, "ws-1", { archivedAt: 9000 });
        },
        restoreThread: async (threadId) => {
          restoredCalls.push(threadId);
          return makeThread(threadId, "ws-1", { archivedAt: null });
        },
      },
    });

    const queryClient = createTestQueryClient();
    queryClient.setQueryData(THREADS_QUERY_KEY, [t1, t2, t3]);
    useNavigationStore.setState({
      activeView: "home",
      activeWorkspaceId: "ws-1",
      activeThreadId: "t-1",
    });

    const archiveResult = await archiveWorkspaceThreadsBatch([t1, t2], {
      queryClient,
    });
    expect(archivedCalls).toEqual(["t-1", "t-2"]);
    expect(archiveResult.archivedThreads.map((t) => t.id)).toEqual([
      "t-1",
      "t-2",
    ]);
    expect(archiveResult.failedIds).toEqual([]);
    // Must advance past both archived t-1 and t-2 directly to surviving t-3.
    expect(useNavigationStore.getState().activeThreadId).toBe("t-3");

    const restoreResult = await restoreWorkspaceThreadsBatch(["t-1", "t-2"], {
      queryClient,
    });
    expect(restoredCalls).toEqual(["t-1", "t-2"]);
    expect(restoreResult).toEqual({
      restoredIds: ["t-1", "t-2"],
      failedIds: [],
    });
  });

  test("hard-deletes active threads via deleteThread cascade and returns to Home when no workspace threads remain", async () => {
    const deletedCalls: string[] = [];
    const t1 = makeThread("t-1", "ws-1", { updatedAt: 3000 });
    const t2 = makeThread("t-2", "ws-1", { updatedAt: 2000 });

    installTestTransports({
      agent: {
        deleteThread: async (threadId): Promise<DeleteThreadResult> => {
          deletedCalls.push(threadId);
          return {
            threadId,
            stoppedActiveTurn: false,
            closedPendingInteractions: 0,
            reclaimedPages: 1,
            worktreeRemoval: null,
          };
        },
      },
    });

    const queryClient = createTestQueryClient();
    queryClient.setQueryData(THREADS_QUERY_KEY, [t1, t2]);
    useNavigationStore.setState({
      activeView: "home",
      activeWorkspaceId: "ws-1",
      activeThreadId: "t-1",
    });

    const result = await deleteWorkspaceThreadsBatch([t1, t2], { queryClient });
    expect(deletedCalls).toEqual(["t-1", "t-2"]);
    expect(result).toEqual({
      deletedIds: ["t-1", "t-2"],
      failedIds: [],
    });
    expect(useNavigationStore.getState().activeThreadId).toBeNull();
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-1");
  });
});
