/**
 * Unit tests for archived-thread grouping, sorting, workspace filter options, and timestamp formatting.
 */
import { describe, expect, test } from "bun:test";
import type { Thread, Workspace } from "@pamu/contracts";
import {
  buildArchiveWorkspaceOptions,
  formatArchiveTimestamp,
  groupArchivedThreadsByWorkspace,
  isArchiveGroupExpanded,
  resolveArchiveWorkspaceFilter,
} from "@/features/settings/archiveUtils";

const WS_ALPHA: Workspace = {
  id: "ws-alpha",
  path: "D:\\Project\\Alpha",
  name: "Alpha",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 2000,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
};

const WS_BETA: Workspace = {
  id: "ws-beta",
  path: "D:\\Project\\Beta",
  name: "Beta",
  available: false,
  isGitRepo: false,
  gitBranch: null,
  lastOpenedAt: 1000,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
};

// Creates an archived thread test fixture with deterministic timestamps.
function makeArchivedThread(
  overrides: Partial<Thread> & { id: string },
): Thread {
  return {
    workspaceId: "ws-alpha",
    workspace: "D:\\Project\\Alpha",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: { provider: "codex", executablePath: null, serverUrl: null },
    instanceId: "codex",
    instanceDisplayName: "Codex",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: overrides.id,
    titleLocked: true,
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
    permissionMode: "read_only",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: 5000,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe("groupArchivedThreadsByWorkspace", () => {
  test("groups archived threads by workspaceId and normalized path fallback, sorting by updatedAt vs createdAt", () => {
    const tAlphaOldCreatedNewUpdated = makeArchivedThread({
      id: "t-a1",
      workspaceId: "ws-alpha",
      workspace: "D:\\Project\\Alpha",
      createdAt: 100,
      updatedAt: 900,
      archivedAt: 5000,
    });
    const tAlphaNewCreatedOldUpdated = makeArchivedThread({
      id: "t-a2",
      workspaceId: "ws-alpha",
      workspace: "D:\\Project\\Alpha",
      createdAt: 400,
      updatedAt: 500,
      archivedAt: 5100,
    });
    const tBetaPathFallback = makeArchivedThread({
      id: "t-b1",
      workspaceId: null,
      workspace: "d:\\project\\beta\\",
      createdAt: 800,
      updatedAt: 850,
      archivedAt: 5200,
    });
    const tUnregistered = makeArchivedThread({
      id: "t-orphan",
      workspaceId: null,
      workspace: "D:\\OldRepos\\LegacyApp",
      createdAt: 50,
      updatedAt: 60,
      archivedAt: 5300,
    });

    const all = [
      tAlphaOldCreatedNewUpdated,
      tAlphaNewCreatedOldUpdated,
      tBetaPathFallback,
      tUnregistered,
    ];

    const byUpdated = groupArchivedThreadsByWorkspace(
      [WS_ALPHA, WS_BETA],
      all,
      "updatedAt",
    );
    expect(byUpdated.map((group) => group.workspaceName)).toEqual([
      "Alpha",
      "Beta",
      "LegacyApp",
    ]);
    expect(byUpdated[0]?.threads.map((t) => t.id)).toEqual(["t-a1", "t-a2"]);
    expect(byUpdated[1]?.workspaceAvailable).toBe(false);
    expect(byUpdated[2]?.workspaceId).toBeNull();

    const byCreated = groupArchivedThreadsByWorkspace(
      [WS_ALPHA, WS_BETA],
      all,
      "createdAt",
    );
    expect(byCreated.map((group) => group.workspaceName)).toEqual([
      "Beta",
      "Alpha",
      "LegacyApp",
    ]);
    expect(byCreated[1]?.threads.map((t) => t.id)).toEqual(["t-a2", "t-a1"]);
  });
});

describe("buildArchiveWorkspaceOptions", () => {
  test("returns unique workspace filter options with archived counts ordered by count and name", () => {
    const threads = [
      makeArchivedThread({ id: "t-1", workspaceId: "ws-alpha" }),
      makeArchivedThread({ id: "t-2", workspaceId: "ws-alpha" }),
      makeArchivedThread({
        id: "t-3",
        workspaceId: "ws-beta",
        workspace: WS_BETA.path,
      }),
    ];

    const options = buildArchiveWorkspaceOptions([WS_ALPHA, WS_BETA], threads);
    expect(options).toEqual([
      { id: "ws-alpha", name: "Alpha", available: true, count: 2 },
      { id: "ws-beta", name: "Beta", available: false, count: 1 },
    ]);
  });
});

describe("formatArchiveTimestamp", () => {
  test("formats valid timestamps non-emptily for zh-CN and en-US and handles zero gracefully", () => {
    const sample = Date.UTC(2026, 4, 15, 9, 30);
    expect(formatArchiveTimestamp(sample, "zh-CN").length).toBeGreaterThan(0);
    expect(formatArchiveTimestamp(sample, "en-US").length).toBeGreaterThan(0);
    expect(formatArchiveTimestamp(0, "zh-CN")).toBe("—");
  });
});

describe("archive filter and expansion helpers", () => {
  test("resets workspace filter to all when the selected workspace no longer has archived items", () => {
    const options = [
      { id: "ws-alpha", name: "Alpha", available: true, count: 2 },
    ];
    expect(resolveArchiveWorkspaceFilter("all", options)).toBe("all");
    expect(resolveArchiveWorkspaceFilter("ws-alpha", options)).toBe("ws-alpha");
    expect(resolveArchiveWorkspaceFilter("ws-beta", options)).toBe("all");
    expect(resolveArchiveWorkspaceFilter("ws-alpha", [])).toBe("all");
  });

  test("forces collapsed archive groups open when filtering is active", () => {
    expect(isArchiveGroupExpanded(false, false)).toBe(false);
    expect(isArchiveGroupExpanded(true, false)).toBe(true);
    expect(isArchiveGroupExpanded(false, true)).toBe(true);
    expect(isArchiveGroupExpanded(true, true)).toBe(true);
  });
});
