/**
 * Unit tests for archived-thread grouping, sorting, workspace filter options, and timestamp formatting.
 */
import { describe, expect, test } from "bun:test";
import type { Thread, Workspace } from "@pamu/contracts";
import {
  ARCHIVE_WORKSPACE_FILTER_ALL,
  buildArchiveWorkspaceOptionsFromCounts,
  collectArchiveWorkspaceGroupKeysFromCounts,
  createArchiveGroupExpansionState,
  formatArchiveTimestamp,
  groupArchivedThreadsByWorkspace,
  isArchiveGroupExpanded,
  reconcileArchiveGroupExpansionState,
  resolveArchiveGroupExpanded,
  resolveArchiveWorkspaceFilter,
  shouldAutoExpandArchiveGroup,
  shouldClearSearchOnEscape,
  toggleArchiveGroupExpansion,
} from "@/features/settings/archive";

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
  autoRunWorktreeSetup: false,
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
  autoRunWorktreeSetup: false,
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
    isTitleLocked: true,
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
    expect(
      resolveArchiveWorkspaceFilter(ARCHIVE_WORKSPACE_FILTER_ALL, options),
    ).toBe(ARCHIVE_WORKSPACE_FILTER_ALL);
    expect(resolveArchiveWorkspaceFilter("ws-alpha", options)).toBe("ws-alpha");
    expect(resolveArchiveWorkspaceFilter("ws-beta", options)).toBe(
      ARCHIVE_WORKSPACE_FILTER_ALL,
    );
    expect(resolveArchiveWorkspaceFilter("ws-alpha", [])).toBe(
      ARCHIVE_WORKSPACE_FILTER_ALL,
    );
  });

  test("forces collapsed archive groups open when filtering is active and honors temporary filter overrides", () => {
    expect(isArchiveGroupExpanded(false, false)).toBe(false);
    expect(isArchiveGroupExpanded(true, false)).toBe(true);
    expect(isArchiveGroupExpanded(false, true)).toBe(true);
    expect(isArchiveGroupExpanded(true, true)).toBe(true);
    expect(isArchiveGroupExpanded(false, true, null)).toBe(true);
    expect(isArchiveGroupExpanded(true, true, false)).toBe(false);
    expect(isArchiveGroupExpanded(false, true, true)).toBe(true);
    expect(isArchiveGroupExpanded(false, false, true)).toBe(false);
    expect(isArchiveGroupExpanded(true, false, false)).toBe(true);
  });

  test("auto-expands only when a single workspace group is present", () => {
    expect(shouldAutoExpandArchiveGroup(0)).toBe(false);
    expect(shouldAutoExpandArchiveGroup(1)).toBe(true);
    expect(shouldAutoExpandArchiveGroup(2)).toBe(false);
    expect(shouldAutoExpandArchiveGroup(5)).toBe(false);
  });

  test("clears archive search on non-composing Escape with non-empty query only", () => {
    const base = {
      key: "Escape",
      defaultPrevented: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 27,
    };
    expect(shouldClearSearchOnEscape(base, "abc")).toBe(true);
    expect(shouldClearSearchOnEscape(base, "")).toBe(false);
    expect(
      shouldClearSearchOnEscape({ ...base, isComposing: true }, "abc"),
    ).toBe(false);
    expect(shouldClearSearchOnEscape({ ...base, keyCode: 229 }, "abc")).toBe(
      false,
    );
    expect(shouldClearSearchOnEscape({ ...base, key: "Process" }, "abc")).toBe(
      false,
    );
    expect(
      shouldClearSearchOnEscape({ ...base, defaultPrevented: true }, "abc"),
    ).toBe(false);
    expect(shouldClearSearchOnEscape({ ...base, shiftKey: true }, "abc")).toBe(
      false,
    );
    expect(shouldClearSearchOnEscape({ ...base, key: "Enter" }, "abc")).toBe(
      false,
    );
  });

  test("preserves manual single-group collapse and multi-group expansion across filter sessions and resets on shrink-to-one", () => {
    const singleGroup = collectArchiveWorkspaceGroupKeysFromCounts(
      [WS_ALPHA],
      [{ workspaceId: "ws-alpha", count: 1 }],
      [makeArchivedThread({ id: "t-1", workspaceId: "ws-alpha" })],
    );
    let state = createArchiveGroupExpansionState(singleGroup.size, false);
    expect(
      resolveArchiveGroupExpanded(
        state,
        "ws:ws-alpha",
        singleGroup.size,
        false,
      ),
    ).toBe(true);

    // Manually collapsing the sole unfiltered group must survive entering and exiting search.
    state = toggleArchiveGroupExpansion(state, "ws:ws-alpha", false, false);
    state = reconcileArchiveGroupExpansionState(state, singleGroup, true);
    expect(
      resolveArchiveGroupExpanded(state, "ws:ws-alpha", singleGroup.size, true),
    ).toBe(true);
    state = reconcileArchiveGroupExpansionState(state, singleGroup, false);
    expect(
      resolveArchiveGroupExpanded(
        state,
        "ws:ws-alpha",
        singleGroup.size,
        false,
      ),
    ).toBe(false);

    // Multi-group manual expansion survives a filter session where the group is absent, and filter overrides do not leak.
    const twoGroups = collectArchiveWorkspaceGroupKeysFromCounts(
      [WS_ALPHA, WS_BETA],
      [
        { workspaceId: "ws-alpha", count: 1 },
        { workspaceId: "ws-beta", count: 1 },
      ],
      [
        makeArchivedThread({ id: "t-a", workspaceId: "ws-alpha" }),
        makeArchivedThread({
          id: "t-b",
          workspaceId: "ws-beta",
          workspace: WS_BETA.path,
        }),
      ],
    );
    let multi = createArchiveGroupExpansionState(twoGroups.size, false);
    multi = toggleArchiveGroupExpansion(multi, "ws:ws-beta", true, false);
    multi = reconcileArchiveGroupExpansionState(multi, twoGroups, true);
    multi = toggleArchiveGroupExpansion(multi, "ws:ws-alpha", false, true);
    expect(
      resolveArchiveGroupExpanded(multi, "ws:ws-alpha", twoGroups.size, true),
    ).toBe(false);
    // Exiting and re-entering filter clears the temporary collapse override while keeping ws:beta expanded.
    multi = reconcileArchiveGroupExpansionState(multi, twoGroups, false);
    expect(
      resolveArchiveGroupExpanded(multi, "ws:ws-beta", twoGroups.size, false),
    ).toBe(true);
    expect(
      resolveArchiveGroupExpanded(multi, "ws:ws-alpha", twoGroups.size, false),
    ).toBe(false);
    multi = reconcileArchiveGroupExpansionState(multi, twoGroups, true);
    expect(
      resolveArchiveGroupExpanded(multi, "ws:ws-alpha", twoGroups.size, true),
    ).toBe(true);

    // Removed unfiltered group keys are pruned without losing surviving group overrides.
    const threeGroups = new Set([...twoGroups, "ws:ws-gamma"]);
    multi = reconcileArchiveGroupExpansionState(multi, threeGroups, false);
    multi = toggleArchiveGroupExpansion(multi, "ws:ws-gamma", true, false);
    multi = reconcileArchiveGroupExpansionState(multi, twoGroups, false);
    expect(multi.unfilteredOpenByGroup["ws:ws-gamma"]).toBeUndefined();
    expect(multi.unfilteredOpenByGroup["ws:ws-beta"]).toBe(true);

    // Shrinking unfiltered groups from 2 to 1 resets stale overrides and auto-expands the remaining group.
    multi = toggleArchiveGroupExpansion(multi, "ws:ws-alpha", false, false);
    multi = reconcileArchiveGroupExpansionState(multi, singleGroup, false);
    expect(
      resolveArchiveGroupExpanded(
        multi,
        "ws:ws-alpha",
        singleGroup.size,
        false,
      ),
    ).toBe(true);
    expect(multi.unfilteredOpenByGroup).toEqual({});
  });

  test("builds workspace options, unfiltered group keys, and group totalCount from SQLite workspaceCounts", () => {
    const workspaceCounts = [
      { workspaceId: "ws-beta", count: 40 },
      { workspaceId: "ws-alpha", count: 65 },
      {
        workspaceId: null,
        executionRootPath: "D:\\Scratch\\Unassigned",
        count: 3,
      },
      {
        workspaceId: null,
        executionRootPath: "D:\\Scratch\\Other",
        count: 7,
      },
    ];
    expect(
      buildArchiveWorkspaceOptionsFromCounts(
        [WS_ALPHA, WS_BETA],
        workspaceCounts,
      ),
    ).toEqual([
      { id: "ws-alpha", name: "Alpha", available: true, count: 65 },
      { id: "ws-beta", name: "Beta", available: false, count: 40 },
    ]);

    const pageOneOnlyAlpha = [
      makeArchivedThread({ id: "t-a1", workspaceId: "ws-alpha" }),
    ];
    const keys = collectArchiveWorkspaceGroupKeysFromCounts(
      [WS_ALPHA, WS_BETA],
      workspaceCounts,
      pageOneOnlyAlpha,
    );
    expect(keys.has("ws:ws-alpha")).toBe(true);
    expect(keys.has("ws:ws-beta")).toBe(true);
    expect(keys.has("path:d:/scratch/unassigned")).toBe(true);
    expect(keys.has("path:d:/scratch/other")).toBe(true);

    const groups = groupArchivedThreadsByWorkspace(
      [WS_ALPHA, WS_BETA],
      pageOneOnlyAlpha,
      "updatedAt",
      workspaceCounts,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.totalCount).toBe(65);

    const withUnassigned = groupArchivedThreadsByWorkspace(
      [WS_ALPHA, WS_BETA],
      [
        ...pageOneOnlyAlpha,
        makeArchivedThread({
          id: "t-null-1",
          workspaceId: null,
          workspace: "D:\\Scratch\\Unassigned",
        }),
        makeArchivedThread({
          id: "t-null-2",
          workspaceId: null,
          workspace: "D:\\Scratch\\Other",
        }),
      ],
      "updatedAt",
      workspaceCounts,
    );
    const firstUnassigned = withUnassigned.find(
      (g) => g.workspacePath === "D:\\Scratch\\Unassigned",
    );
    const secondUnassigned = withUnassigned.find(
      (g) => g.workspacePath === "D:\\Scratch\\Other",
    );
    expect(firstUnassigned?.totalCount).toBe(3);
    expect(secondUnassigned?.totalCount).toBe(7);
  });

  test("counts path-matched orphan archived threads into registered workspace filter options and merges Windows case/separator variants", () => {
    const winAlpha: Workspace = { ...WS_ALPHA, path: "C:\\Repos\\Alpha" };
    const winBeta: Workspace = { ...WS_BETA, path: "C:\\Repos\\Beta" };
    const workspaceCounts = [
      { workspaceId: "ws-alpha", count: 2 },
      {
        workspaceId: null,
        executionRootPath: "c:/repos/alpha/",
        count: 3,
      },
      {
        workspaceId: null,
        executionRootPath: "C:\\repos\\BETA\\",
        count: 4,
      },
      {
        workspaceId: null,
        executionRootPath: "C:\\OldRepos\\LegacyApp",
        count: 2,
      },
      {
        workspaceId: null,
        executionRootPath: "c:/oldrepos/legacyapp/",
        count: 5,
      },
    ];

    expect(
      buildArchiveWorkspaceOptionsFromCounts(
        [winAlpha, winBeta],
        workspaceCounts,
      ),
    ).toEqual([
      { id: "ws-alpha", name: "Alpha", available: true, count: 5 },
      { id: "ws-beta", name: "Beta", available: false, count: 4 },
    ]);

    const groups = groupArchivedThreadsByWorkspace(
      [winAlpha, winBeta],
      [
        makeArchivedThread({
          id: "t-a-bound",
          workspaceId: "ws-alpha",
          workspace: winAlpha.path,
        }),
        makeArchivedThread({
          id: "t-a-orphan",
          workspaceId: null,
          workspace: "c:/repos/alpha/",
        }),
        makeArchivedThread({
          id: "t-legacy-1",
          workspaceId: null,
          workspace: "C:\\OldRepos\\LegacyApp",
        }),
        makeArchivedThread({
          id: "t-legacy-2",
          workspaceId: null,
          workspace: "c:/oldrepos/legacyapp/",
        }),
      ],
      "updatedAt",
      workspaceCounts,
    );
    const alphaGroup = groups.find((g) => g.workspaceId === "ws-alpha");
    expect(alphaGroup?.totalCount).toBe(5);
    expect(alphaGroup?.threads).toHaveLength(2);

    const legacyGroups = groups.filter((g) => g.workspaceId === null);
    expect(legacyGroups).toHaveLength(1);
    expect(legacyGroups[0]?.totalCount).toBe(7);
    expect(legacyGroups[0]?.threads).toHaveLength(2);
  });
});
