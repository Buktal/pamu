/**
 * Unit tests for workspace grouping, filtering, relative timestamps, and middle path truncation.
 */
import { describe, expect, test } from "bun:test";
import type { Thread, Workspace } from "@pamu/contracts";
import {
  DEFAULT_VISIBLE_UNPINNED_THREADS,
  groupThreadsByWorkspace,
  moveWorkspaceByOffset,
  reorderWorkspacesByDrop,
  selectNextActiveThreadAfterRemoval,
  sliceVisibleWorkspaceThreads,
  sortWorkspaceThreads,
  truncatePathMiddle,
  validateThreadTitleInput,
} from "@/features/workspace/workspaceUtils";
import { formatRelativeTime } from "@/lib/format";

const WS_PAMU: Workspace = {
  id: "ws-pamu",
  path: "D:\\Project\\Pamu",
  name: "Pamu",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 2000,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
  autoRunWorktreeSetup: false,
};

const WS_NOTES: Workspace = {
  id: "ws-notes",
  path: "D:\\Docs\\PlainNotes",
  name: "PlainNotes",
  available: false,
  isGitRepo: false,
  gitBranch: null,
  lastOpenedAt: 1000,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
  autoRunWorktreeSetup: false,
};

const THREAD_A: Thread = {
  id: "th-1",
  workspaceId: "ws-pamu",
  workspace: "D:\\Project\\Pamu",
  worktreePath: null,
  worktreeBranch: null,
  executionRootAvailable: true,
  provider: { provider: "codex", executablePath: null, serverUrl: null },
  instanceId: "codex",
  instanceDisplayName: "Codex",
  instanceAccentColor: null,
  instanceDeleted: false,
  title: "Fix sidebar layout",
  isTitleLocked: false,
  nativeSessionId: "sess-1",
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
  createdAt: 2000,
  updatedAt: 2500,
};

const THREAD_B: Thread = {
  id: "th-2",
  workspaceId: null,
  workspace: "d:\\docs\\plainnotes\\",
  worktreePath: null,
  worktreeBranch: null,
  executionRootAvailable: true,
  provider: { provider: "claude", executablePath: null, serverUrl: null },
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
  createdAt: 1000,
  updatedAt: 1500,
};

// Builds a test Thread fixture with sensible active-thread defaults.
function makeThread(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    workspaceId: "ws-pamu",
    workspace: "D:\\Project\\Pamu",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: { provider: "codex", executablePath: null, serverUrl: null },
    instanceId: "codex",
    instanceDisplayName: "Codex",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: overrides.id,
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
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe("groupThreadsByWorkspace", () => {
  test("groups threads by workspaceId with normalized path fallback", () => {
    const result = groupThreadsByWorkspace(
      [WS_PAMU, WS_NOTES],
      [THREAD_A, THREAD_B],
      "",
    );
    expect(result.groups).toHaveLength(2);
    expect(result.groups[0]?.threads.map((t) => t.id)).toEqual(["th-1"]);
    expect(result.groups[1]?.threads.map((t) => t.id)).toEqual(["th-2"]);
    expect(result.unmatchedThreads).toEqual([]);
  });

  test("filters by thread title, provider label, and workspace branch", () => {
    const byTitle = groupThreadsByWorkspace(
      [WS_PAMU, WS_NOTES],
      [THREAD_A, THREAD_B],
      "sidebar",
    );
    expect(byTitle.groups).toHaveLength(1);
    expect(byTitle.groups[0]?.workspace.id).toBe("ws-pamu");

    const byProvider = groupThreadsByWorkspace(
      [WS_PAMU, WS_NOTES],
      [THREAD_A, THREAD_B],
      "claude code",
    );
    expect(byProvider.groups).toHaveLength(1);
    expect(byProvider.groups[0]?.workspace.id).toBe("ws-notes");
  });
});

describe("formatRelativeTime", () => {
  test("formats Chinese and English compact durations without ago suffixes", () => {
    const now = 1_750_000_000_000;
    expect(formatRelativeTime(now - 20_000, "zh-CN", now)).toBe("刚刚");
    expect(formatRelativeTime(now - 20_000, "en-US", now)).toBe("now");
    expect(formatRelativeTime(now - 5 * 60_000, "zh-CN", now)).toBe("5分钟");
    expect(formatRelativeTime(now - 3 * 3600_000, "en-US", now)).toBe("3h");
    expect(formatRelativeTime(now - 2 * 86_400_000, "zh-CN", now)).toBe("2天");
  });
});

describe("truncatePathMiddle", () => {
  test("preserves short paths and compresses long paths with an ellipsis", () => {
    expect(truncatePathMiddle("D:\\Project\\Pamu", 30)).toBe(
      "D:\\Project\\Pamu",
    );
    const shortened = truncatePathMiddle(
      "C:\\Users\\Developer\\Workspaces\\Organization\\SuperLongProjectName",
      28,
    );
    expect(shortened.length).toBe(28);
    expect(shortened.includes("…")).toBe(true);
    expect(shortened.endsWith("ProjectName")).toBe(true);
  });
});

describe("thread organization helpers", () => {
  test("sorts pinned threads first (most recently pinned first) and excludes archived threads from workspace groups", () => {
    const tOld = makeThread({ id: "t-old", updatedAt: 100 });
    const tNew = makeThread({ id: "t-new", updatedAt: 500 });
    const tPin1 = makeThread({ id: "t-pin-1", updatedAt: 200, pinnedAt: 1000 });
    const tPin2 = makeThread({ id: "t-pin-2", updatedAt: 50, pinnedAt: 2000 });
    const tArchived = makeThread({
      id: "t-archived",
      updatedAt: 9999,
      archivedAt: 3000,
    });

    const sorted = sortWorkspaceThreads([tOld, tNew, tPin1, tPin2]);
    expect(sorted.map((t) => t.id)).toEqual([
      "t-pin-2",
      "t-pin-1",
      "t-new",
      "t-old",
    ]);

    const grouped = groupThreadsByWorkspace(
      [WS_PAMU],
      [tOld, tNew, tPin1, tPin2, tArchived],
      "",
    );
    expect(grouped.groups[0]?.threads.map((t) => t.id)).toEqual([
      "t-pin-2",
      "t-pin-1",
      "t-new",
      "t-old",
    ]);
  });

  test("slices all pinned threads plus bounded unpinned batches until showAll is enabled", () => {
    const pinned = [
      makeThread({ id: "p-1", pinnedAt: 2000 }),
      makeThread({ id: "p-2", pinnedAt: 1000 }),
    ];
    const unpinned = Array.from({ length: 14 }, (_, idx) =>
      makeThread({ id: `u-${idx}`, updatedAt: 1000 - idx }),
    );
    const all = [...pinned, ...unpinned];

    const firstPage = sliceVisibleWorkspaceThreads(
      all,
      DEFAULT_VISIBLE_UNPINNED_THREADS,
      false,
    );
    expect(firstPage.visible).toHaveLength(12);
    expect(firstPage.visible.slice(0, 2).map((t) => t.id)).toEqual([
      "p-1",
      "p-2",
    ]);
    expect(firstPage.remainingCount).toBe(4);

    const filtered = sliceVisibleWorkspaceThreads(
      all,
      DEFAULT_VISIBLE_UNPINNED_THREADS,
      true,
    );
    expect(filtered.visible).toHaveLength(16);
    expect(filtered.remainingCount).toBe(0);
  });

  test("selects next active thread in the same workspace or falls back to Home keeping workspaceId", () => {
    const t1 = makeThread({ id: "t-1", updatedAt: 300 });
    const t2 = makeThread({ id: "t-2", updatedAt: 200 });
    const t3 = makeThread({ id: "t-3", updatedAt: 100 });
    const otherWs = makeThread({
      id: "t-other",
      workspaceId: "ws-notes",
      workspace: WS_NOTES.path,
      updatedAt: 900,
    });

    // Deleting top thread picks the next thread in the same workspace.
    expect(
      selectNextActiveThreadAfterRemoval([t1, t2, t3, otherWs], t1),
    ).toEqual({
      nextThreadId: "t-2",
      workspaceId: "ws-pamu",
    });

    // Deleting last thread in workspace picks previous sibling.
    expect(
      selectNextActiveThreadAfterRemoval([t1, t2, t3, otherWs], t3),
    ).toEqual({
      nextThreadId: "t-2",
      workspaceId: "ws-pamu",
    });

    // Deleting sole thread in workspace returns null nextThreadId while keeping workspaceId.
    expect(selectNextActiveThreadAfterRemoval([t1, otherWs], t1)).toEqual({
      nextThreadId: null,
      workspaceId: "ws-pamu",
    });
  });

  test("validates manual thread titles against empty and 120-character bounds", () => {
    expect(validateThreadTitleInput("   \n\t ")).toEqual({
      ok: false,
      reason: "empty",
    });
    const exact120 = "会".repeat(120);
    expect(validateThreadTitleInput(`  ${exact120}  `)).toEqual({
      ok: true,
      title: exact120,
    });
    expect(validateThreadTitleInput("会".repeat(121))).toEqual({
      ok: false,
      reason: "too-long",
    });
    expect(validateThreadTitleInput("  First line\nSecond line  ")).toEqual({
      ok: true,
      title: "First line Second line",
    });
  });

  test("preserves fixed workspace group order even when a later workspace has a newer thread", () => {
    const olderThread = makeThread({
      id: "th-old",
      workspaceId: WS_PAMU.id,
      workspace: WS_PAMU.path,
      updatedAt: 1000,
    });
    const newerThread = makeThread({
      id: "th-new",
      workspaceId: WS_NOTES.id,
      workspace: WS_NOTES.path,
      updatedAt: 999999,
    });
    const secondOlderThread = makeThread({
      id: "th-second-old",
      workspaceId: WS_NOTES.id,
      workspace: WS_NOTES.path,
      updatedAt: 5000,
    });
    const grouped = groupThreadsByWorkspace(
      [WS_PAMU, WS_NOTES],
      [olderThread, secondOlderThread, newerThread],
      "",
    );
    expect(grouped.groups.map((g) => g.workspace.id)).toEqual([
      WS_PAMU.id,
      WS_NOTES.id,
    ]);
    // Threads inside each workspace still sort by most recently updated.
    expect(grouped.groups[1]?.threads.map((t) => t.id)).toEqual([
      "th-new",
      "th-second-old",
    ]);
  });

  test("computes next workspace order for drag-and-drop and up/down offset moves", () => {
    const ids = ["ws-a", "ws-b", "ws-c"];
    expect(reorderWorkspacesByDrop(ids, "ws-c", "ws-a", "before")).toEqual([
      "ws-c",
      "ws-a",
      "ws-b",
    ]);
    expect(reorderWorkspacesByDrop(ids, "ws-a", "ws-b", "after")).toEqual([
      "ws-b",
      "ws-a",
      "ws-c",
    ]);
    // No-op drops return null so callers skip redundant IPC writes.
    expect(reorderWorkspacesByDrop(ids, "ws-a", "ws-b", "before")).toBeNull();
    expect(reorderWorkspacesByDrop(ids, "ws-b", "ws-b", "after")).toBeNull();

    expect(moveWorkspaceByOffset(ids, "ws-b", -1)).toEqual([
      "ws-b",
      "ws-a",
      "ws-c",
    ]);
    expect(moveWorkspaceByOffset(ids, "ws-b", 1)).toEqual([
      "ws-a",
      "ws-c",
      "ws-b",
    ]);
    expect(moveWorkspaceByOffset(ids, "ws-a", -1)).toBeNull();
    expect(moveWorkspaceByOffset(ids, "ws-c", 1)).toBeNull();
  });
});
