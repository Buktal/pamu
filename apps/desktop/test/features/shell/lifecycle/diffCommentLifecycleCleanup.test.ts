/**
 * Cross-store lifecycle integration tests verifying synchronized cleanup of persisted inline
 * file, diff, and checkpoint comments upon workspace removal, managed worktree removal /
 * bulk cleanup, thread hard deletion (preserving archive), and checkpoint pruning.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ManagedWorktreeInfo,
  StreamMessage,
  Thread,
  ThreadSnapshot,
  TurnCheckpointSummary,
} from "@pamu/contracts";
import {
  resetAppStateForTests,
  startShellLifecycleForTests,
} from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import { threadProjectionStore } from "@/agent/projection";
import {
  archiveWorkspaceThread,
  deleteArchivedWorkspaceThreads,
  deleteWorkspaceThread,
  removeWorkspaceFromList,
} from "@/features/workspace/workspaceCommands";
import { useManagedWorktreesDialogStore } from "@/features/workspace/worktree-manage";
import { buildCheckpointDiffCommentScopeKey } from "@/lib/diff-comments";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { useDiffCommentStore } from "@/state";

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    workspaceId: "ws-1",
    workspace: "/repos/ws-1",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "codex",
      executablePath: null,
      serverUrl: null,
    },
    instanceId: "inst-1",
    instanceDisplayName: "Codex",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Cleanup Test",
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
    modelId: "gpt-5",
    reasoningEffort: "medium",
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeWorktree(
  overrides: Partial<ManagedWorktreeInfo> = {},
): ManagedWorktreeInfo {
  const bucket = overrides.bucket ?? "wt111111";
  const path = overrides.path ?? `/data/worktrees/${bucket}/repo`;
  return {
    workspaceId: "ws-1",
    path,
    executionPath: path,
    executionRootKey: path,
    bucket,
    repoName: "repo",
    branch: `pamu/${bucket}`,
    headOid: "abcdef1234567890",
    mergeBase: "main",
    health: "ready",
    locked: false,
    lockReason: null,
    prunable: false,
    prunableReason: null,
    hasSubmodules: false,
    mergedIntoTarget: true,
    dirty: {
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      totalCount: 0,
      isDirty: false,
    },
    probePending: false,
    threads: [],
    activeOperationId: null,
    terminalCount: 0,
    ...overrides,
  };
}

function makeCheckpoint(
  turnId: string,
  status: TurnCheckpointSummary["status"],
): TurnCheckpointSummary {
  return {
    turnId,
    status,
    executionRoot: "/repos/ws-1",
    files: [],
    fileCount: 0,
    additionCount: 0,
    deletionCount: 0,
    filesTruncated: false,
    headChanged: false,
    concurrentSiblingTurn: false,
    errorCode: null,
    errorMessage: null,
    restoredAt: null,
    updatedAt: 100,
  };
}

function seedComment(scopeKey: string, label = "note"): void {
  const res = useDiffCommentStore.getState().addComment(scopeKey, {
    filePath: "src/app.ts",
    side: "file",
    startLine: 1,
    endLine: 1,
    codeExcerpt: "const x = 1;",
    body: label,
  });
  expect(res.ok).toBe(true);
}

afterEach(() => {
  resetAppStateForTests();
});

describe("diffComment lifecycle cleanup wiring", () => {
  test("clears main, worktree, and checkpoint comments when a workspace is removed", async () => {
    installTestTransports({
      agent: {
        removeWorkspace: async () => {},
      },
    });
    const dispose = startShellLifecycleForTests();
    try {
      const ws1Main = buildExecutionRootKey("ws-1", null);
      const ws1Wt = buildExecutionRootKey("ws-1", "/wt/feature");
      const ws1Cp = buildCheckpointDiffCommentScopeKey(ws1Main, "th-1", "t-1");
      const ws2Main = buildExecutionRootKey("ws-2", null);

      seedComment(ws1Main, "main");
      seedComment(ws1Wt, "wt");
      seedComment(ws1Cp, "cp");
      seedComment(ws2Main, "keep");

      const ok = await removeWorkspaceFromList("ws-1");
      expect(ok).toBe(true);

      const remaining = useDiffCommentStore.getState().commentsByRoot;
      expect(remaining[ws1Main]).toBeUndefined();
      expect(remaining[ws1Wt]).toBeUndefined();
      expect(remaining[ws1Cp]).toBeUndefined();
      expect(remaining[ws2Main]).toHaveLength(1);
    } finally {
      dispose();
    }
  });

  test("clears removed and bulk-cleaned managed worktree roots and their checkpoints while preserving main and sibling worktrees", async () => {
    const wtA = makeWorktree({ bucket: "aaaa", path: "/wt/a" });
    const wtB = makeWorktree({ bucket: "bbbb", path: "/wt/b" });
    const wtKeep = makeWorktree({ bucket: "cccc", path: "/wt/keep" });

    installTestTransports({
      agent: {
        listManagedWorktrees: async (workspaceId) => ({
          workspaceId,
          isGitRepo: true,
          worktrees: [wtA, wtB, wtKeep],
        }),
        removeManagedWorktree: async (req) => ({
          status: "removed",
          worktreePath: req.worktreePath,
          dirty: null,
          locked: false,
          lockReason: null,
          hasSubmodules: false,
          blockers: [],
          deletedBranch: null,
          branchPreserved: null,
          branchRetentionReason: null,
          failureCode: null,
          errorMessage: null,
        }),
        bulkCleanupManagedWorktrees: async (req) => ({
          workspaceId: req.workspaceId,
          removedPaths: [wtB.path],
          prunedPaths: ["/wt/stale"],
          deletedBranches: [],
          skipped: [],
        }),
      },
    });
    const dispose = startShellLifecycleForTests();
    try {
      const mainKey = buildExecutionRootKey("ws-1", null);
      const wtAKey = buildExecutionRootKey("ws-1", wtA.path);
      const wtACp = buildCheckpointDiffCommentScopeKey(wtAKey, "th-a", "t-1");
      const wtBKey = buildExecutionRootKey("ws-1", wtB.path);
      const wtStaleKey = buildExecutionRootKey("ws-1", "/wt/stale");
      const wtKeepKey = buildExecutionRootKey("ws-1", wtKeep.path);

      for (const key of [
        mainKey,
        wtAKey,
        wtACp,
        wtBKey,
        wtStaleKey,
        wtKeepKey,
      ]) {
        seedComment(key);
      }

      await useManagedWorktreesDialogStore.getState().openDialog("ws-1");
      useManagedWorktreesDialogStore.getState().requestRemove(wtA);
      expect(
        await useManagedWorktreesDialogStore.getState().confirmRemove(),
      ).toBe(true);

      let state = useDiffCommentStore.getState().commentsByRoot;
      expect(state[wtAKey]).toBeUndefined();
      expect(state[wtACp]).toBeUndefined();
      expect(state[mainKey]).toHaveLength(1);
      expect(state[wtBKey]).toHaveLength(1);
      expect(state[wtKeepKey]).toHaveLength(1);

      useManagedWorktreesDialogStore.getState().requestBulkCleanup();
      expect(
        await useManagedWorktreesDialogStore.getState().confirmBulkCleanup(),
      ).toBe(true);

      state = useDiffCommentStore.getState().commentsByRoot;
      expect(state[wtBKey]).toBeUndefined();
      expect(state[wtStaleKey]).toBeUndefined();
      expect(state[mainKey]).toHaveLength(1);
      expect(state[wtKeepKey]).toHaveLength(1);
    } finally {
      dispose();
    }
  });

  test("preserves checkpoint comments on archive, and clears them on single or batch thread hard delete", async () => {
    const thread1 = makeThread({ id: "th-1" });
    const thread2 = makeThread({ id: "th-2", archivedAt: 10 });
    const thread3 = makeThread({ id: "th-3", archivedAt: 10 });

    installTestTransports({
      agent: {
        archiveThread: async () => ({ ...thread1, archivedAt: 20 }),
        deleteThread: async () => ({
          threadId: thread1.id,
          stoppedActiveTurn: false,
          closedPendingInteractions: 0,
          reclaimedPages: 0,
          worktreeRemoval: null,
        }),
        deleteArchivedThreads: async (ids) => ({
          deletedThreadIds: ids,
          skippedThreadIds: [],
          reclaimedPages: 0,
        }),
      },
    });
    const dispose = startShellLifecycleForTests();
    try {
      const mainKey = buildExecutionRootKey("ws-1", null);
      const cp1 = buildCheckpointDiffCommentScopeKey(mainKey, "th-1", "t-1");
      const cp2 = buildCheckpointDiffCommentScopeKey(mainKey, "th-2", "t-1");
      const cp3 = buildCheckpointDiffCommentScopeKey(mainKey, "th-3", "t-1");
      seedComment(mainKey, "live");
      seedComment(cp1, "cp1");
      seedComment(cp2, "cp2");
      seedComment(cp3, "cp3");

      // Archiving must NOT drop checkpoint comments.
      await archiveWorkspaceThread(thread1);
      expect(useDiffCommentStore.getState().commentsByRoot[cp1]).toHaveLength(
        1,
      );

      // Hard deleting thread-1 clears cp1 while keeping live main comments and cp2/cp3.
      await deleteWorkspaceThread(thread1);
      expect(
        useDiffCommentStore.getState().commentsByRoot[cp1],
      ).toBeUndefined();
      expect(
        useDiffCommentStore.getState().commentsByRoot[mainKey],
      ).toHaveLength(1);
      expect(useDiffCommentStore.getState().commentsByRoot[cp2]).toHaveLength(
        1,
      );

      // Batch deleting archived threads clears cp2 and cp3 cleanly.
      await deleteArchivedWorkspaceThreads([thread2.id, thread3.id]);
      expect(
        useDiffCommentStore.getState().commentsByRoot[cp2],
      ).toBeUndefined();
      expect(
        useDiffCommentStore.getState().commentsByRoot[cp3],
      ).toBeUndefined();
      expect(
        useDiffCommentStore.getState().commentsByRoot[mainKey],
      ).toHaveLength(1);
    } finally {
      dispose();
    }
  });

  test("clears checkpoint comments on live turnCheckpointUpdated(pruned) events, out-of-window prunes, snapshot hydration, and external thread_deleted close", async () => {
    const stream = {
      listener: null as ((message: StreamMessage) => void) | null,
    };
    const initialSnapshot: ThreadSnapshot = {
      thread: makeThread({ id: "th-cp" }),
      seq: 2,
      turns: [
        {
          id: "turn-hydrated-pruned",
          kind: "standard",
          ordinal: 1,
          instanceId: null,
          provider: null,
          modelId: null,
          prompt: "p1",
          response: "r1",
          status: "completed",
          permissionMode: "auto_edit",
          attachments: [],
          references: [],
          error: null,
          items: [],
          failure: null,
          checkpoint: makeCheckpoint("turn-hydrated-pruned", "pruned"),
          startedAt: 1,
          completedAt: 2,
          skills: [],
        },
        {
          id: "turn-live",
          kind: "standard",
          ordinal: 2,
          instanceId: null,
          provider: null,
          modelId: null,
          prompt: "p2",
          response: "r2",
          status: "completed",
          permissionMode: "auto_edit",
          attachments: [],
          references: [],
          error: null,
          items: [],
          failure: null,
          checkpoint: makeCheckpoint("turn-live", "ready"),
          startedAt: 3,
          completedAt: 4,
          skills: [],
        },
        {
          id: "turn-keep",
          kind: "standard",
          ordinal: 3,
          instanceId: null,
          provider: null,
          modelId: null,
          prompt: "p3",
          response: "r3",
          status: "completed",
          permissionMode: "auto_edit",
          attachments: [],
          references: [],
          error: null,
          items: [],
          failure: null,
          checkpoint: makeCheckpoint("turn-keep", "ready"),
          startedAt: 5,
          completedAt: 6,
          skills: [],
        },
      ],
      requests: [],
      plan: null,
      capabilities: null,
      notices: [],
      olderCursor: "cursor-0",
      hasMoreHistory: true,
      totalTurnCount: 10,
      compactionStarting: false,
      queuedFollowups: [],
      followupPauseReason: null,
      pendingImmediateFollowupId: null,
    };

    installTestTransports({
      agent: {
        subscribeThread: async (_threadId, onMessage) => {
          stream.listener = onMessage;
          onMessage({ type: "snapshot", snapshot: initialSnapshot });
          return {
            subscriptionId: "sub-cp",
            unsubscribe: async () => {
              stream.listener = null;
            },
          };
        },
        fetchThreadSnapshot: async () => initialSnapshot,
      },
    });
    const dispose = startShellLifecycleForTests();
    try {
      const mainKey = buildExecutionRootKey("ws-1", null);
      const cpHydratedPruned = buildCheckpointDiffCommentScopeKey(
        mainKey,
        "th-cp",
        "turn-hydrated-pruned",
      );
      const cpOutOfWindow = buildCheckpointDiffCommentScopeKey(
        mainKey,
        "th-cp",
        "turn-old-off-page",
      );
      const cpLive = buildCheckpointDiffCommentScopeKey(
        mainKey,
        "th-cp",
        "turn-live",
      );
      const cpKeep = buildCheckpointDiffCommentScopeKey(
        mainKey,
        "th-cp",
        "turn-keep",
      );

      for (const scope of [cpHydratedPruned, cpOutOfWindow, cpLive, cpKeep]) {
        seedComment(scope);
      }

      // 1. Hydrating snapshot immediately purges already-pruned turn checkpoint comments.
      await threadProjectionStore.getState().activateThread("th-cp");
      expect(
        useDiffCommentStore.getState().commentsByRoot[cpHydratedPruned],
      ).toBeUndefined();
      expect(
        useDiffCommentStore.getState().commentsByRoot[cpLive],
      ).toHaveLength(1);
      expect(
        useDiffCommentStore.getState().commentsByRoot[cpKeep],
      ).toHaveLength(1);

      // 2. Live `turnCheckpointUpdated` with `status: "pruned"` clears matching in-window checkpoint.
      stream.listener?.({
        type: "event",
        seq: 3,
        change: {
          type: "turnCheckpointUpdated",
          turnId: "turn-live",
          checkpoint: makeCheckpoint("turn-live", "pruned"),
        },
      });
      expect(
        useDiffCommentStore.getState().commentsByRoot[cpLive],
      ).toBeUndefined();
      expect(
        useDiffCommentStore.getState().commentsByRoot[cpKeep],
      ).toHaveLength(1);

      // 3. Even an off-page older turn pruned event clears its checkpoint scope.
      stream.listener?.({
        type: "event",
        seq: 4,
        change: {
          type: "turnCheckpointUpdated",
          turnId: "turn-old-off-page",
          checkpoint: makeCheckpoint("turn-old-off-page", "pruned"),
        },
      });
      expect(
        useDiffCommentStore.getState().commentsByRoot[cpOutOfWindow],
      ).toBeUndefined();
      expect(
        useDiffCommentStore.getState().commentsByRoot[cpKeep],
      ).toHaveLength(1);

      // 4. External `thread_deleted` stream close cleans remaining checkpoint scopes for the thread.
      stream.listener?.({ type: "closed", reason: "thread_deleted" });
      expect(
        useDiffCommentStore.getState().commentsByRoot[cpKeep],
      ).toBeUndefined();
    } finally {
      dispose();
      await threadProjectionStore.getState().activateThread(null);
    }
  });
});
