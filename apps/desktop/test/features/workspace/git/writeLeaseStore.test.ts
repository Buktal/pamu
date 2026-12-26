/**
 * Unit tests for the single-source workspace write-lease store (`writeLeaseStore`).
 * Covers live derivation across all three authoritative sources (active mutating execution roots,
 * backend Git status snapshot flags, and transient mutation rejections) and verifies zero
 * write-lease recomputations across 60fps streaming `textDelta` frames.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type {
  PermissionMode,
  StreamMessage,
  TurnStatus,
  Workspace,
} from "@pamu/contracts";
import { createStore } from "zustand/vanilla";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  type ActiveMutatingExecutionRoot,
  createThreadProjectionStore,
  deriveAllActiveMutatingExecutionRoots,
  type StreamFrameScheduler,
  type ThreadProjection,
} from "@/agent/projection";
import { createWorkspaceWriteLeaseStore } from "@/features/workspace/git/writeLeaseStore";
import { createExecutionRootTarget } from "@/lib/executionRoot";

const ROOT_A = createExecutionRootTarget({
  workspaceId: "ws-a",
  workspacePath: "D:\\Project\\RepoA",
});

const ROOT_B = createExecutionRootTarget({
  workspaceId: "ws-b",
  workspacePath: "D:\\Project\\RepoB",
});

const WORKSPACE_A: Workspace = {
  id: "ws-a",
  name: "Repo A",
  path: "D:\\Project\\RepoA",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 1,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
};

afterEach(() => {
  resetTestTransports();
});

// Builds a minimal thread projection fixture for write-lease reactivity tests.
function makeProjection(params: {
  threadId: string;
  workspaceId: string | null;
  workspacePath: string;
  permissionMode: PermissionMode;
  turnStatus: TurnStatus;
}): ThreadProjection {
  return {
    threadId: params.threadId,
    status: "live",
    error: null,
    gapRecoveries: 0,
    itemDetails: {},
    itemDetailOrder: [],
    hasNewerHistory: false,
    newerCursor: null,
    loadingOlder: false,
    loadingNewer: false,
    historyError: null,
    anchoredTurnId: null,
    anchorNonce: 0,
    snapshot: {
      seq: 1,
      thread: {
        id: params.threadId,
        workspaceId: params.workspaceId,
        workspace: params.workspacePath,
        worktreePath: null,
        worktreeBranch: null,
        executionRootAvailable: true,
        provider: {
          provider: "claude",
          executablePath: null,
          serverUrl: null,
        },
        instanceId: "claude",
        instanceDisplayName: "Claude",
        instanceAccentColor: null,
        instanceDeleted: false,
        title: "Session",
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
        permissionMode: params.permissionMode,
        modelId: null,
        reasoningEffort: null,
        pinnedAt: null,
        archivedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
      turns: [
        {
          id: "turn-1",
          kind: "standard",
          ordinal: 1,
          instanceId: null,
          provider: null,
          modelId: null,
          prompt: "Modify code",
          response: "",
          status: params.turnStatus,
          permissionMode: params.permissionMode,
          error: null,
          failure: null,
          checkpoint: null,
          startedAt: 1,
          completedAt: null,
          items: [],
          attachments: [],
          references: [],
          queue: null,
          skills: [],
        },
      ],
      requests: [],
      plan: null,
      capabilities: {
        textStreaming: true,
        toolProgress: true,
        interrupt: true,
        approval: true,
        question: true,
        resume: true,
        imageInline: false,
        pdfInline: false,
        maxInlineAttachmentBytes: null,
        maxInlineTotalBytes: null,
        modelCatalog: false,
        slashCommands: false,
        hotSwitchModel: false,
        hotSwitchPermission: false,
        compact: false,
        compactCustomInstructions: false,
        forkSession: false,
        forkAtTurn: false,
        listNativeSessions: false,
        subagents: false,
        subagentCancel: false,
        contextUsage: false,
        externalMcp: true,
        dynamicCapabilities: false,
      },
      notices: [],
      olderCursor: null,
      hasMoreHistory: false,
      totalTurnCount: 1,
    },
  };
}

describe("writeLeaseStore", () => {
  test("reactively tracks active mutating roots, ignores read_only turns, and clears on completion", () => {
    const projectionStore = createStore<{
      activeMutatingExecutionRoots: Readonly<
        Record<string, ActiveMutatingExecutionRoot>
      >;
    }>(() => ({ activeMutatingExecutionRoots: {} }));

    const leaseStore = createWorkspaceWriteLeaseStore({ projectionStore });
    leaseStore.getState().bindExecutionRoot(ROOT_A);
    expect(leaseStore.getState().writeLeaseBusy).toBe(false);

    // Read-only turn on the same workspace does NOT occupy the write lease.
    projectionStore.setState({
      activeMutatingExecutionRoots: deriveAllActiveMutatingExecutionRoots({
        t1: makeProjection({
          threadId: "t1",
          workspaceId: "ws-a",
          workspacePath: WORKSPACE_A.path,
          permissionMode: "read_only",
          turnStatus: "running",
        }),
      }),
    });
    expect(leaseStore.getState().activeMutatingTurn).toBe(false);
    expect(leaseStore.getState().writeLeaseBusy).toBe(false);

    // Active mutating turn on matching physical path occupies the write lease reactively.
    projectionStore.setState({
      activeMutatingExecutionRoots: deriveAllActiveMutatingExecutionRoots({
        t2: makeProjection({
          threadId: "t2",
          workspaceId: null,
          workspacePath: "d:/project/repoa/",
          permissionMode: "auto_edit",
          turnStatus: "running",
        }),
      }),
    });
    expect(leaseStore.getState().activeMutatingTurn).toBe(true);
    expect(leaseStore.getState().writeLeaseBusy).toBe(true);

    // Rebinding the same execution root preserves snapshot & turn occupancy; resetWorkspaceSnapshot keeps active turn.
    leaseStore.getState().markMutationBlocked(true);
    leaseStore.getState().bindExecutionRoot({
      ...ROOT_A,
    });
    expect(leaseStore.getState().activeMutatingTurn).toBe(true);
    expect(leaseStore.getState().mutationWriteLeaseBlocked).toBe(true);

    leaseStore.getState().resetWorkspaceSnapshot();
    expect(leaseStore.getState().activeMutatingTurn).toBe(true);
    expect(leaseStore.getState().writeLeaseBusy).toBe(true);

    // Completing the turn also clears any stale mutation-blocked latch automatically.
    leaseStore.getState().markMutationBlocked(true);
    projectionStore.setState({
      activeMutatingExecutionRoots: deriveAllActiveMutatingExecutionRoots({
        t2: makeProjection({
          threadId: "t2",
          workspaceId: null,
          workspacePath: "d:/project/repoa/",
          permissionMode: "auto_edit",
          turnStatus: "completed",
        }),
      }),
    });
    expect(leaseStore.getState().activeMutatingTurn).toBe(false);
    expect(leaseStore.getState().mutationWriteLeaseBlocked).toBe(false);
    expect(leaseStore.getState().writeLeaseBusy).toBe(false);

    // Binding null clears execution root and write-lease state; dispose detaches live projection subscription.
    leaseStore.getState().bindExecutionRoot(null);
    expect(leaseStore.getState().executionRoot).toBeNull();
    expect(leaseStore.getState().writeLeaseBusy).toBe(false);

    leaseStore.getState().bindExecutionRoot(ROOT_A);
    leaseStore.getState().dispose();
    projectionStore.setState({
      activeMutatingExecutionRoots: deriveAllActiveMutatingExecutionRoots({
        t3: makeProjection({
          threadId: "t3",
          workspaceId: "ws-a",
          workspacePath: WORKSPACE_A.path,
          permissionMode: "auto_edit",
          turnStatus: "running",
        }),
      }),
    });
    expect(leaseStore.getState().activeMutatingTurn).toBe(false);
  });

  test("triggers zero write-lease recomputations across 60 consecutive streaming textDelta frames", async () => {
    const stream = {
      emit: null as ((message: StreamMessage) => void) | null,
    };
    const pendingFrames: Array<() => void> = [];
    const manualScheduler: StreamFrameScheduler = {
      schedule: (cb) => {
        pendingFrames.push(cb);
        return () => {};
      },
    };

    installTestTransports({
      agent: {
        subscribeThread: async (_threadId, onMessage) => {
          stream.emit = onMessage;
          return { subscriptionId: "sub-stream", unsubscribe: async () => {} };
        },
      },
    });

    const projectionStore = createThreadProjectionStore(12, 24, {
      frameScheduler: manualScheduler,
    });
    const leaseStore = createWorkspaceWriteLeaseStore({ projectionStore });
    leaseStore.getState().bindExecutionRoot(ROOT_A);

    const syncSpy = spyOn(leaseStore.getState(), "syncActiveMutatingRoots");

    await projectionStore.getState().activateThread("t-stream");
    const initialSnapshot = makeProjection({
      threadId: "t-stream",
      workspaceId: "ws-a",
      workspacePath: WORKSPACE_A.path,
      permissionMode: "auto_edit",
      turnStatus: "running",
    }).snapshot;
    const emit = stream.emit;
    if (!initialSnapshot || !emit) {
      throw new Error("Expected initial snapshot and active stream emitter");
    }

    // Turn enters active mutating state -> write lease recomputes once and marks busy.
    emit({ type: "snapshot", snapshot: initialSnapshot });
    expect(leaseStore.getState().writeLeaseBusy).toBe(true);
    expect(syncSpy).toHaveBeenCalledTimes(1);

    const rootsRefBeforeDeltas =
      projectionStore.getState().activeMutatingExecutionRoots;

    // Push 60 consecutive textDelta frames (~1 second of 60fps streaming).
    for (let i = 1; i <= 60; i += 1) {
      emit({
        type: "event",
        seq: 1 + i,
        change: {
          type: "textDelta",
          turnId: "turn-1",
          itemId: "item-1",
          text: `chunk-${i} `,
        },
      });
      const flush = pendingFrames.shift();
      flush?.();
    }

    // Projection text updated 60 times, yet activeMutatingExecutionRoots stayed referentially identical -> 0 recomputations!
    expect(
      projectionStore.getState().projections["t-stream"]?.snapshot?.turns[0]
        ?.response,
    ).toContain("chunk-60");
    expect(projectionStore.getState().activeMutatingExecutionRoots).toBe(
      rootsRefBeforeDeltas,
    );
    expect(syncSpy).toHaveBeenCalledTimes(1);

    // Turn finishes -> write lease recomputes once more and unlocks.
    emit({
      type: "event",
      seq: 62,
      change: {
        type: "turnState",
        turnId: "turn-1",
        status: "completed",
        queue: null,
        error: null,
        failure: null,
        completedAt: 2,
      },
    });
    expect(leaseStore.getState().writeLeaseBusy).toBe(false);
    expect(syncSpy).toHaveBeenCalledTimes(2);

    leaseStore.getState().dispose();
  });

  test("combines snapshot busy and mutation rejection flags and resets cleanly on execution root switch", () => {
    const leaseStore = createWorkspaceWriteLeaseStore();
    leaseStore.getState().bindExecutionRoot(ROOT_A);

    leaseStore.getState().markMutationBlocked(true);
    expect(leaseStore.getState().writeLeaseBusy).toBe(true);
    expect(leaseStore.getState().mutationWriteLeaseBlocked).toBe(true);

    // A clean host snapshot clears stale mutation-blocked state.
    leaseStore.getState().syncFromSnapshot(false);
    expect(leaseStore.getState().writeLeaseBusy).toBe(false);
    expect(leaseStore.getState().mutationWriteLeaseBlocked).toBe(false);

    // Snapshot busy keeps writeLeaseBusy true until cleared or execution root switches.
    leaseStore.getState().syncFromSnapshot(true);
    expect(leaseStore.getState().writeLeaseBusy).toBe(true);

    leaseStore.getState().bindExecutionRoot(ROOT_B);
    expect(leaseStore.getState().snapshotWriteLeaseBusy).toBe(false);
    expect(leaseStore.getState().writeLeaseBusy).toBe(false);
  });

  test("unlocks write lease when a background thread settles after switching away", async () => {
    const emitters = new Map<string, (message: StreamMessage) => void>();
    const pendingFrames: Array<() => void> = [];
    const manualScheduler: StreamFrameScheduler = {
      schedule: (cb) => {
        pendingFrames.push(cb);
        return () => {};
      },
    };

    installTestTransports({
      agent: {
        subscribeThread: async (threadId, onMessage) => {
          emitters.set(threadId, onMessage);
          return {
            subscriptionId: `sub-${threadId}`,
            unsubscribe: async () => {},
          };
        },
      },
    });

    const projectionStore = createThreadProjectionStore(12, 24, {
      frameScheduler: manualScheduler,
    });
    const leaseStore = createWorkspaceWriteLeaseStore({ projectionStore });
    leaseStore.getState().bindExecutionRoot(ROOT_A);

    await projectionStore.getState().activateThread("t-bg-a");
    const snapA = makeProjection({
      threadId: "t-bg-a",
      workspaceId: "ws-a",
      workspacePath: WORKSPACE_A.path,
      permissionMode: "auto_edit",
      turnStatus: "running",
    }).snapshot;
    if (!snapA) throw new Error("Expected snapshot A");
    emitters.get("t-bg-a")?.({ type: "snapshot", snapshot: snapA });
    expect(leaseStore.getState().writeLeaseBusy).toBe(true);

    // Switch to thread B; thread A's stale running snapshot remains cached in LRU.
    await projectionStore.getState().activateThread("t-bg-b");
    const snapB = makeProjection({
      threadId: "t-bg-b",
      workspaceId: "ws-a",
      workspacePath: WORKSPACE_A.path,
      permissionMode: "read_only",
      turnStatus: "running",
    }).snapshot;
    if (!snapB) throw new Error("Expected snapshot B");
    emitters.get("t-bg-b")?.({ type: "snapshot", snapshot: snapB });
    expect(leaseStore.getState().writeLeaseBusy).toBe(true);

    // Background completion clears thread A's active mutating root directly.
    projectionStore.getState().clearActiveMutatingRoot("t-bg-a");
    expect(leaseStore.getState().writeLeaseBusy).toBe(false);

    // Subsequent streaming delta on thread B must NOT resurrect thread A's stale lock.
    emitters.get("t-bg-b")?.({
      type: "event",
      seq: 2,
      change: {
        type: "textDelta",
        turnId: "turn-1",
        itemId: "item-1",
        text: "reading...",
      },
    });
    pendingFrames.shift()?.();
    expect(leaseStore.getState().writeLeaseBusy).toBe(false);

    leaseStore.getState().dispose();
  });
});
