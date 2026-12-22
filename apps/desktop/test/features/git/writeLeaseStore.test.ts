/**
 * Unit tests for the single-source workspace write-lease store (`writeLeaseStore`).
 * Covers live derivation across all three authoritative sources: active mutating Agent turn
 * projections, backend Git status snapshot flags, and transient mutation rejections.
 */

import { describe, expect, test } from "bun:test";
import type { PermissionMode, TurnStatus, Workspace } from "@pamu/contracts";
import { createStore } from "zustand/vanilla";
import type { ThreadProjection } from "@/agent/projection";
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
        titleLocked: false,
        nativeSession: null,
        forkedFromThreadId: null,
        forkedFromTurnId: null,
        forkedFromTurnOrdinal: null,
        importedFromNative: false,
        importSourceProvider: null,
        importHistoryTruncated: false,
        importedAt: null,
        contextUsage: null,
        contextUsagePending: false,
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
  test("reactively tracks active mutating turns, ignores read_only turns, and clears on completion", () => {
    const projectionStore = createStore<{
      projections: Record<string, ThreadProjection>;
    }>(() => ({ projections: {} }));

    const leaseStore = createWorkspaceWriteLeaseStore({ projectionStore });
    leaseStore.getState().bindExecutionRoot(ROOT_A);
    expect(leaseStore.getState().writeLeaseBusy).toBe(false);

    // Read-only turn on the same workspace does NOT occupy the write lease.
    projectionStore.setState({
      projections: {
        t1: makeProjection({
          threadId: "t1",
          workspaceId: "ws-a",
          workspacePath: WORKSPACE_A.path,
          permissionMode: "read_only",
          turnStatus: "running",
        }),
      },
    });
    expect(leaseStore.getState().activeMutatingTurn).toBe(false);
    expect(leaseStore.getState().writeLeaseBusy).toBe(false);

    // Active mutating turn on matching physical path occupies the write lease reactively.
    projectionStore.setState({
      projections: {
        t2: makeProjection({
          threadId: "t2",
          workspaceId: null,
          workspacePath: "d:/project/repoa/",
          permissionMode: "auto_edit",
          turnStatus: "running",
        }),
      },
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
      projections: {
        t2: makeProjection({
          threadId: "t2",
          workspaceId: null,
          workspacePath: "d:/project/repoa/",
          permissionMode: "auto_edit",
          turnStatus: "completed",
        }),
      },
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
      projections: {
        t3: makeProjection({
          threadId: "t3",
          workspaceId: "ws-a",
          workspacePath: WORKSPACE_A.path,
          permissionMode: "auto_edit",
          turnStatus: "running",
        }),
      },
    });
    expect(leaseStore.getState().activeMutatingTurn).toBe(false);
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
});
