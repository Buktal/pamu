/**
 * Behavior tests for the pure sidebar multi-selection state machine, visible-order collector,
 * stale-ID reconciliation, and batch action summary derivation.
 */

import { describe, expect, test } from "bun:test";
import type { Thread, Workspace } from "@pamu/contracts";
import type { ThreadActivitySnapshot } from "@/features/shell/sidebar/sidebarAttentionFilter";
import {
  applySidebarThreadClick,
  clearSidebarSelection,
  collectVisibleSidebarThreadIds,
  deriveBatchSelectionSummary,
  EMPTY_SIDEBAR_SELECTION,
  reconcileSidebarSelection,
  removeSidebarSelectionIds,
} from "@/features/shell/sidebar/sidebarSelectionModel";
import type { WorkspaceThreadGroup } from "@/features/workspace/workspaceUtils";

function makeWorkspace(id: string): Workspace {
  return {
    id,
    name: id,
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

const ORDERED = ["t-1", "t-2", "t-3", "t-4", "t-5"] as const;

describe("sidebarSelectionModel", () => {
  test("toggles individual items with Mod+Click and maintains anchor fallback", () => {
    const step1 = applySidebarThreadClick(EMPTY_SIDEBAR_SELECTION, {
      threadId: "t-2",
      orderedVisibleIds: ORDERED,
      activeThreadId: "t-1",
      modifiers: { shiftKey: false, modKey: true },
    });
    expect(step1.navigate).toBe(false);
    expect(step1.selection).toEqual({
      selectedIds: ["t-2"],
      anchorId: "t-2",
    });

    const step2 = applySidebarThreadClick(step1.selection, {
      threadId: "t-4",
      orderedVisibleIds: ORDERED,
      activeThreadId: "t-1",
      modifiers: { shiftKey: false, modKey: true },
    });
    expect(step2.navigate).toBe(false);
    expect(step2.selection).toEqual({
      selectedIds: ["t-2", "t-4"],
      anchorId: "t-4",
    });

    // Toggling off the current anchor falls back to the last remaining selected item.
    const step3 = applySidebarThreadClick(step2.selection, {
      threadId: "t-4",
      orderedVisibleIds: ORDERED,
      activeThreadId: "t-1",
      modifiers: { shiftKey: false, modKey: true },
    });
    expect(step3.selection).toEqual({
      selectedIds: ["t-2"],
      anchorId: "t-2",
    });

    // Toggling off the final selected item returns empty selection.
    const step4 = applySidebarThreadClick(step3.selection, {
      threadId: "t-2",
      orderedVisibleIds: ORDERED,
      activeThreadId: "t-1",
      modifiers: { shiftKey: false, modKey: true },
    });
    expect(step4.selection).toEqual(EMPTY_SIDEBAR_SELECTION);
  });

  test("selects contiguous forward and backward ranges on Shift+Click and supports additive Mod+Shift+Click", () => {
    // Starting fresh from activeThreadId when no explicit anchor exists yet.
    const forward = applySidebarThreadClick(EMPTY_SIDEBAR_SELECTION, {
      threadId: "t-4",
      orderedVisibleIds: ORDERED,
      activeThreadId: "t-2",
      modifiers: { shiftKey: true, modKey: false },
    });
    expect(forward.navigate).toBe(false);
    expect(forward.selection).toEqual({
      selectedIds: ["t-2", "t-3", "t-4"],
      anchorId: "t-2",
    });

    // Consecutive Shift+Click adjusts range backward around the preserved anchor.
    const backward = applySidebarThreadClick(forward.selection, {
      threadId: "t-1",
      orderedVisibleIds: ORDERED,
      activeThreadId: "t-2",
      modifiers: { shiftKey: true, modKey: false },
    });
    expect(backward.selection).toEqual({
      selectedIds: ["t-1", "t-2"],
      anchorId: "t-2",
    });

    // Mod+Shift+Click unions the new range onto existing selection without dropping prior items.
    const seed = { selectedIds: ["t-1"], anchorId: "t-4" };
    const unioned = applySidebarThreadClick(seed, {
      threadId: "t-5",
      orderedVisibleIds: ORDERED,
      activeThreadId: null,
      modifiers: { shiftKey: true, modKey: true },
    });
    expect(unioned.selection).toEqual({
      selectedIds: ["t-1", "t-4", "t-5"],
      anchorId: "t-4",
    });

    // Shift+Click with neither anchor nor activeThreadId visible selects just the clicked item.
    const isolated = applySidebarThreadClick(EMPTY_SIDEBAR_SELECTION, {
      threadId: "t-3",
      orderedVisibleIds: ORDERED,
      activeThreadId: "t-missing",
      modifiers: { shiftKey: true, modKey: false },
    });
    expect(isolated.selection).toEqual({
      selectedIds: ["t-3"],
      anchorId: "t-3",
    });
  });

  test("plain click clears multi-selection and signals normal navigation", () => {
    const initial = { selectedIds: ["t-1", "t-2"], anchorId: "t-1" };
    const result = applySidebarThreadClick(initial, {
      threadId: "t-3",
      orderedVisibleIds: ORDERED,
      activeThreadId: "t-1",
      modifiers: { shiftKey: false, modKey: false },
    });
    expect(result.navigate).toBe(true);
    expect(result.selection).toEqual(EMPTY_SIDEBAR_SELECTION);
  });

  test("clears selection idempotently and auto-prunes stale or explicitly removed IDs without dangling anchors", () => {
    expect(clearSidebarSelection(EMPTY_SIDEBAR_SELECTION)).toBe(
      EMPTY_SIDEBAR_SELECTION,
    );
    const active = { selectedIds: ["t-1", "t-2", "t-3"], anchorId: "t-2" };
    expect(clearSidebarSelection(active)).toEqual(EMPTY_SIDEBAR_SELECTION);

    // Preserves referential stability when every selected ID and anchor remains valid.
    const unchanged = reconcileSidebarSelection(
      active,
      new Set(["t-1", "t-2", "t-3", "t-4"]),
    );
    expect(unchanged).toBe(active);

    // Drops deleted/archived anchor and converges anchorId onto remaining tail item.
    const pruned = reconcileSidebarSelection(active, new Set(["t-1", "t-3"]));
    expect(pruned).toEqual({
      selectedIds: ["t-1", "t-3"],
      anchorId: "t-3",
    });

    // Drops all items when owning workspace is deleted.
    const allRemoved = reconcileSidebarSelection(active, new Set(["t-other"]));
    expect(allRemoved).toEqual(EMPTY_SIDEBAR_SELECTION);

    // Removes succeeded batch IDs while keeping failed IDs selected for retry.
    const partial = removeSidebarSelectionIds(active, new Set(["t-1", "t-2"]));
    expect(partial).toEqual({
      selectedIds: ["t-3"],
      anchorId: "t-3",
    });
  });

  test("collects visible thread IDs respecting collapse and pagination normally, and bypassing both in attention mode", () => {
    const ws1Threads = Array.from({ length: 12 }, (_, idx) =>
      makeThread(`w1-${idx}`, "ws-1", { updatedAt: 5000 - idx }),
    );
    const ws2Threads = [makeThread("w2-0", "ws-2"), makeThread("w2-1", "ws-2")];
    const groups: WorkspaceThreadGroup[] = [
      { workspace: makeWorkspace("ws-1"), threads: ws1Threads },
      { workspace: makeWorkspace("ws-2"), threads: ws2Threads },
    ];

    // Normal mode: ws-1 capped at default 10 unpinned, ws-2 collapsed.
    const normalIds = collectVisibleSidebarThreadIds({
      groups,
      collapsedIds: { "ws-2": true },
      visibleUnpinnedLimits: {},
      attentionOnly: false,
    });
    expect(normalIds).toHaveLength(10);
    expect(normalIds[0]).toBe("w1-0");
    expect(normalIds[9]).toBe("w1-9");

    // Normal mode with expanded limit on ws-1 reveals all 12.
    const expandedIds = collectVisibleSidebarThreadIds({
      groups,
      collapsedIds: { "ws-2": true },
      visibleUnpinnedLimits: { "ws-1": 20 },
      attentionOnly: false,
    });
    expect(expandedIds).toHaveLength(12);

    // Attention mode ignores both collapsedIds and pagination caps.
    const attentionIds = collectVisibleSidebarThreadIds({
      groups,
      collapsedIds: { "ws-1": true, "ws-2": true },
      visibleUnpinnedLimits: {},
      attentionOnly: true,
    });
    expect(attentionIds).toHaveLength(14);
    expect(attentionIds.slice(-2)).toEqual(["w2-0", "w2-1"]);
  });

  test("derives batch action summary accurately for mixed pinned, running, pending-approval, and unread selections", () => {
    const tPinned = makeThread("t-pinned", "ws-1", { pinnedAt: 500 });
    const tRunning = makeThread("t-running", "ws-1");
    const tApproval = makeThread("t-approval", "ws-1");
    const tUnread = makeThread("t-unread", "ws-1", { pinnedAt: 600 });
    const byId = new Map(
      [tPinned, tRunning, tApproval, tUnread].map((thread) => [
        thread.id,
        thread,
      ]),
    );
    const activity: ThreadActivitySnapshot = {
      runningThreadIds: { "t-running": true },
      pendingApprovalThreadIds: { "t-approval": true },
      pendingSideChatApprovalByThreadId: {},
      unreadOutcomeByThreadId: { "t-unread": "completed" },
    };

    const mixed = deriveBatchSelectionSummary(
      ["t-pinned", "t-running", "t-approval", "t-unread"],
      byId,
      activity,
    );
    expect(mixed.count).toBe(4);
    expect(mixed.archivableThreads.map((t) => t.id)).toEqual([
      "t-pinned",
      "t-unread",
    ]);
    expect(mixed.allPinned).toBe(false);
    expect(mixed.nextPinned).toBe(true);
    expect(mixed.unreadThreadIds).toEqual(["t-unread"]);

    const allPinnedSummary = deriveBatchSelectionSummary(
      ["t-pinned", "t-unread"],
      byId,
      activity,
    );
    expect(allPinnedSummary.allPinned).toBe(true);
    expect(allPinnedSummary.nextPinned).toBe(false);

    const runningOnlySummary = deriveBatchSelectionSummary(
      ["t-running", "t-approval"],
      byId,
      activity,
    );
    expect(runningOnlySummary.archivableThreads).toEqual([]);
    expect(runningOnlySummary.unreadThreadIds).toEqual([]);
  });
});
