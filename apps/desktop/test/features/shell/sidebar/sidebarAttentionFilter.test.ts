/**
 * Behavior tests for the sidebar "Pending / Unread" pure attention filter model.
 * Verifies in-memory aggregation of running, pending-approval, unread-failed, and
 * unread-complete threads across all workspaces regardless of collapse or pagination limits.
 */

import { describe, expect, test } from "bun:test";
import type { Thread, Workspace } from "@pamu/contracts";
import {
  countAttentionThreads,
  filterAttentionWorkspaceGroups,
  isThreadAttentionActive,
  type ThreadActivitySnapshot,
} from "@/features/shell/sidebar/sidebarAttentionFilter";
import type { WorkspaceThreadGroup } from "@/features/workspace/workspaceUtils";
import { countUnreadAttentionThreads } from "@/state";

function makeWorkspace(id: string, name: string): Workspace {
  return {
    id,
    name,
    path: `/tmp/${id}`,
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  };
}

function makeThread(
  id: string,
  workspaceId: string,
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

function makeActivity(
  overrides: Partial<ThreadActivitySnapshot> = {},
): ThreadActivitySnapshot {
  return {
    runningThreadIds: {},
    pendingApprovalThreadIds: {},
    pendingSideChatApprovalByThreadId: {},
    unreadOutcomeByThreadId: {},
    ...overrides,
  };
}

describe("sidebarAttentionFilter", () => {
  test("classifies running, pending-approval, unread-failed, and unread-complete threads as active attention items", () => {
    const activity = makeActivity({
      pendingApprovalThreadIds: { "t-approval": true },
      runningThreadIds: { "t-running": true },
      unreadOutcomeByThreadId: {
        "t-failed": "failed",
        "t-complete": "completed",
      },
    });

    expect(isThreadAttentionActive(activity, "t-approval")).toBe(true);
    expect(isThreadAttentionActive(activity, "t-running")).toBe(true);
    expect(isThreadAttentionActive(activity, "t-failed")).toBe(true);
    expect(isThreadAttentionActive(activity, "t-complete")).toBe(true);
    expect(isThreadAttentionActive(activity, "t-idle")).toBe(false);
  });

  test("aggregates matching threads across all workspaces, omits idle groups, ignores archived threads, and orders by urgency then recency", () => {
    const ws1 = makeWorkspace("ws-1", "alpha");
    const ws2 = makeWorkspace("ws-2", "beta");
    const ws3 = makeWorkspace("ws-3", "gamma");

    // Put attention thread past DEFAULT_VISIBLE_UNPINNED_THREADS (10) in ws-1.
    const fillerIdle = Array.from({ length: 12 }, (_, idx) =>
      makeThread(`t-idle-${idx}`, "ws-1", { updatedAt: 5000 - idx }),
    );
    const tCompleteOld = makeThread("t-complete-old", "ws-1", {
      updatedAt: 100,
    });
    const tCompleteNew = makeThread("t-complete-new", "ws-1", {
      updatedAt: 900,
    });
    const tFailed = makeThread("t-failed", "ws-1", { updatedAt: 200 });
    const tRunning = makeThread("t-running", "ws-1", { updatedAt: 150 });
    const tApproval = makeThread("t-approval", "ws-1", { updatedAt: 50 });
    const tArchived = makeThread("t-archived", "ws-1", {
      updatedAt: 9999,
      archivedAt: 9999,
    });

    const tBetaIdle = makeThread("t-beta-idle", "ws-2", { updatedAt: 4000 });
    const tGammaRunning = makeThread("t-gamma-running", "ws-3", {
      updatedAt: 300,
    });

    const groups: WorkspaceThreadGroup[] = [
      {
        workspace: ws1,
        threads: [
          ...fillerIdle,
          tCompleteOld,
          tCompleteNew,
          tFailed,
          tRunning,
          tApproval,
          tArchived,
        ],
      },
      { workspace: ws2, threads: [tBetaIdle] },
      { workspace: ws3, threads: [tGammaRunning] },
    ];

    const activity = makeActivity({
      pendingApprovalThreadIds: { "t-approval": true, "t-archived": true },
      runningThreadIds: { "t-running": true, "t-gamma-running": true },
      unreadOutcomeByThreadId: {
        "t-failed": "failed",
        "t-complete-old": "completed",
        "t-complete-new": "completed",
      },
    });

    expect(countAttentionThreads(groups, activity)).toBe(6);

    const filtered = filterAttentionWorkspaceGroups(groups, activity);
    expect(filtered.map((group) => group.workspace.id)).toEqual([
      "ws-1",
      "ws-3",
    ]);
    expect(filtered[0]?.threads.map((thread) => thread.id)).toEqual([
      "t-approval",
      "t-running",
      "t-failed",
      "t-complete-new",
      "t-complete-old",
    ]);
    expect(filtered[1]?.threads.map((thread) => thread.id)).toEqual([
      "t-gamma-running",
    ]);
  });

  test("returns zero count and empty groups when no active thread needs attention", () => {
    const groups: WorkspaceThreadGroup[] = [
      {
        workspace: makeWorkspace("ws-1", "alpha"),
        threads: [makeThread("t-1", "ws-1"), makeThread("t-2", "ws-1")],
      },
    ];
    const activity = makeActivity({
      runningThreadIds: { "t-orphan": true },
    });

    expect(countAttentionThreads(groups, activity)).toBe(0);
    expect(filterAttentionWorkspaceGroups(groups, activity)).toEqual([]);
  });

  test("includes parent primary threads with pending side-chat approvals at pending-approval urgency with 1:1 OS unread badge parity and zero double-counting", () => {
    const ws1 = makeWorkspace("ws-1", "alpha");
    const tParent = makeThread("t-parent", "ws-1", { updatedAt: 100 });
    const tRunning = makeThread("t-running", "ws-1", { updatedAt: 500 });
    const tIdle = makeThread("t-idle", "ws-1", { updatedAt: 900 });
    const groups: WorkspaceThreadGroup[] = [
      { workspace: ws1, threads: [tIdle, tRunning, tParent] },
    ];
    const activity = makeActivity({
      runningThreadIds: { "t-running": true },
      pendingSideChatApprovalByThreadId: {
        "side-child-1": "t-parent",
        "side-child-2": "t-parent",
      },
    });

    expect(isThreadAttentionActive(activity, "t-parent")).toBe(true);
    expect(isThreadAttentionActive(activity, "side-child-1")).toBe(true);
    expect(isThreadAttentionActive(activity, "t-idle")).toBe(false);
    expect(countAttentionThreads(groups, activity)).toBe(2);
    expect(countUnreadAttentionThreads(activity)).toBe(1);
    const filtered = filterAttentionWorkspaceGroups(groups, activity);
    expect(filtered[0]?.threads.map((thread) => thread.id)).toEqual([
      "t-parent",
      "t-running",
    ]);

    // Primary thread having side-chat approval + primary approval + unread outcome still counts once.
    const overlapping = makeActivity({
      runningThreadIds: { "t-running": true },
      pendingApprovalThreadIds: { "t-parent": true },
      pendingSideChatApprovalByThreadId: { "side-child-1": "t-parent" },
      unreadOutcomeByThreadId: { "t-parent": "completed" },
    });
    expect(countAttentionThreads(groups, overlapping)).toBe(2);
    expect(countUnreadAttentionThreads(overlapping)).toBe(1);
  });
});
