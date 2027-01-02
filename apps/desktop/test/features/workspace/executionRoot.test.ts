import { describe, expect, test } from "bun:test";
import type { Thread, Workspace } from "@pamu/contracts";
import {
  buildExecutionRootKey,
  createExecutionRootTarget,
  deriveExecutionRootContext,
  matchesExecutionRootEvent,
  normalizeExecutionRootPathKey,
  resolveThreadExecutionPath,
} from "@/features/workspace";
import {
  deriveCommandTargetExecutionRoot,
  resolveWorkspaceMainExecutionRoot,
  stripWindowsVerbatimPrefix,
  truncatePathMiddle,
} from "@/lib/executionRoot";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-1",
    path: "/repos/pamu",
    name: "pamu",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
    ...overrides,
  };
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    workspaceId: "ws-1",
    workspace: "/repos/pamu",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "claude",
      instanceId: "claude",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "claude",
    instanceDisplayName: null,
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Test thread",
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
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe("executionRoot", () => {
  test("normalizes POSIX and Windows paths into deterministic comparable keys", () => {
    expect(normalizeExecutionRootPathKey("/repos/pamu/")).toBe("/repos/pamu");
    expect(normalizeExecutionRootPathKey("/")).toBe("/");
    expect(normalizeExecutionRootPathKey("///")).toBe("/");
    expect(
      normalizeExecutionRootPathKey("C:\\Worktrees\\a1b2c3d4\\Pamu\\"),
    ).toBe("c:/worktrees/a1b2c3d4/pamu");
    expect(normalizeExecutionRootPathKey("c:/worktrees/a1b2c3d4/pamu")).toBe(
      "c:/worktrees/a1b2c3d4/pamu",
    );
    expect(normalizeExecutionRootPathKey("D:\\")).toBe("d:/");
    expect(normalizeExecutionRootPathKey("/Repos/Alpha/")).not.toBe(
      normalizeExecutionRootPathKey("/repos/alpha/"),
    );
    // Align WSL2 UNC and Windows verbatim paths with Rust `normalize_identity_key`.
    expect(
      normalizeExecutionRootPathKey(
        "\\\\wsl.localhost\\Ubuntu\\home\\Dev\\Pamu\\",
      ),
    ).toBe("//wsl.localhost/ubuntu/home/dev/pamu");
    expect(
      normalizeExecutionRootPathKey("\\\\wsl$\\Ubuntu\\home\\Dev\\Pamu"),
    ).toBe("//wsl$/ubuntu/home/dev/pamu");
    expect(
      normalizeExecutionRootPathKey(
        "\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\Dev\\Pamu\\",
      ),
    ).toBe("//wsl.localhost/ubuntu/home/dev/pamu");
    expect(
      normalizeExecutionRootPathKey(
        "//?/unc/WSL.LOCALHOST/Ubuntu/home/Dev/Pamu",
      ),
    ).toBe("//wsl.localhost/ubuntu/home/dev/pamu");
    expect(normalizeExecutionRootPathKey("\\\\?\\C:\\Worktrees\\Demo\\")).toBe(
      "c:/worktrees/demo",
    );
    expect(
      stripWindowsVerbatimPrefix(
        "\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\dev\\pamu",
      ),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home\\dev\\pamu");
    expect(stripWindowsVerbatimPrefix("\\\\?\\C:\\Repos\\Pamu")).toBe(
      "C:\\Repos\\Pamu",
    );

    const updated = applySettingsPatch(
      {
        ...DEFAULT_DESKTOP_SETTINGS,
        worktreesDirectory: "C:\\Worktrees\\Demo\\",
        previousWorktreesDirectories: ["c:/worktrees/demo"],
      },
      { worktreesDirectory: "C:\\Worktrees\\Next\\" },
    );
    expect(updated.previousWorktreesDirectories).toEqual([
      "C:\\Worktrees\\Demo\\",
    ]);
  });

  test("builds distinct deterministic rootKeys for main directory and worktrees", () => {
    const mainKey = buildExecutionRootKey("ws-1", null);
    const mainEmptyKey = buildExecutionRootKey("ws-1", "   ");
    const wtAKey = buildExecutionRootKey("ws-1", "C:\\wt\\a1\\pamu\\");
    const wtASlashKey = buildExecutionRootKey("ws-1", "c:/wt/a1/pamu");
    const wtBKey = buildExecutionRootKey("ws-1", "C:\\wt\\b2\\pamu");

    expect(mainKey).toBe("ws-1::main");
    expect(mainEmptyKey).toBe(mainKey);
    expect(wtAKey).toBe("ws-1::wt::c:/wt/a1/pamu");
    expect(wtASlashKey).toBe(wtAKey);
    expect(wtBKey).not.toBe(wtAKey);
    expect(wtAKey).not.toBe(mainKey);
  });

  test("derives main ExecutionRootContext on Home draft stage and worktree context on active worktree thread", () => {
    const workspace = makeWorkspace();
    const homeRoot = deriveExecutionRootContext({ workspace, thread: null });
    expect(homeRoot).toEqual({
      workspaceId: "ws-1",
      workspaceName: "pamu",
      workspacePath: "/repos/pamu",
      worktreePath: null,
      executionPath: "/repos/pamu",
      rootKey: "ws-1::main",
      executionRootKey: "/repos/pamu",
      isWorktree: false,
      workspaceAvailable: true,
      available: true,
      isGitRepo: true,
      gitBranch: "main",
    });

    const wtThread = makeThread({
      worktreePath: "/wt/abcd1234/pamu",
      worktreeBranch: "pamu/abcd1234",
      executionRootAvailable: true,
    });
    const wtRoot = deriveExecutionRootContext({ workspace, thread: wtThread });
    expect(wtRoot).toEqual({
      workspaceId: "ws-1",
      workspaceName: "pamu",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/abcd1234/pamu",
      executionPath: "/wt/abcd1234/pamu",
      rootKey: "ws-1::wt::/wt/abcd1234/pamu",
      executionRootKey: "/wt/abcd1234/pamu",
      isWorktree: true,
      workspaceAvailable: true,
      available: true,
      isGitRepo: true,
      gitBranch: "pamu/abcd1234",
    });
  });

  test("preserves monorepo subdirectory execution path inside a linked worktree", () => {
    const thread = makeThread({
      workspace: "/wt/abcd1234/monorepo/apps/desktop",
      worktreePath: "/wt/abcd1234/monorepo",
    });
    expect(resolveThreadExecutionPath(thread)).toBe(
      "/wt/abcd1234/monorepo/apps/desktop",
    );

    const workspace = makeWorkspace({ path: "/repos/monorepo/apps/desktop" });
    const ctx = deriveExecutionRootContext({ workspace, thread });
    expect(ctx?.executionPath).toBe("/wt/abcd1234/monorepo/apps/desktop");
    expect(ctx?.executionRootKey).toBe("/wt/abcd1234/monorepo/apps/desktop");
    expect(ctx?.rootKey).toBe("ws-1::wt::/wt/abcd1234/monorepo");
  });

  test("matches backend events strictly by workspaceId and execution root identity", () => {
    const mainRoot = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "C:\\repos\\pamu",
      worktreePath: null,
    });
    const wtRootA = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "C:\\repos\\pamu",
      worktreePath: "C:\\wt\\a\\pamu",
    });
    const wtRootB = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "C:\\repos\\pamu",
      worktreePath: "C:\\wt\\b\\pamu",
    });

    expect(
      matchesExecutionRootEvent(mainRoot, {
        workspaceId: "ws-1",
        worktreePath: null,
        executionRootKey: "c:\\repos\\pamu",
      }),
    ).toBe(true);
    expect(
      matchesExecutionRootEvent(mainRoot, {
        workspaceId: "ws-1",
        worktreePath: "C:\\wt\\a\\pamu",
        executionRootKey: "c:\\wt\\a\\pamu",
      }),
    ).toBe(false);
    expect(
      matchesExecutionRootEvent(wtRootA, {
        workspaceId: "ws-1",
        worktreePath: "c:/wt/a/pamu/",
        executionRootKey: "c:\\wt\\a\\pamu",
      }),
    ).toBe(true);
    expect(
      matchesExecutionRootEvent(wtRootA, {
        workspaceId: "ws-1",
        worktreePath: null,
        executionRootKey: "c:\\repos\\pamu",
      }),
    ).toBe(false);
    expect(
      matchesExecutionRootEvent(wtRootA, {
        workspaceId: "ws-1",
        worktreePath: "C:\\wt\\b\\pamu",
        executionRootKey: "c:\\wt\\b\\pamu",
      }),
    ).toBe(false);
    expect(
      matchesExecutionRootEvent(wtRootB, {
        workspaceId: "ws-2",
        worktreePath: "C:\\wt\\b\\pamu",
        executionRootKey: "c:\\wt\\b\\pamu",
      }),
    ).toBe(false);
  });

  test("resolves main workspace execution root for host terminal handoff with fallback and empty guard", () => {
    const ws1 = makeWorkspace({ id: "ws-1", name: "pamu" });
    const ws2 = makeWorkspace({
      id: "ws-2",
      name: "other",
      path: "/repos/other",
    });

    expect(resolveWorkspaceMainExecutionRoot([], null)).toBeNull();
    expect(resolveWorkspaceMainExecutionRoot([ws1, ws2], "ws-2")).toEqual(
      deriveExecutionRootContext({ workspace: ws2, thread: null }),
    );
    expect(resolveWorkspaceMainExecutionRoot([ws1, ws2], "missing")).toEqual(
      deriveExecutionRootContext({ workspace: ws1, thread: null }),
    );
  });

  test("reconstructs command-target ExecutionRootContext for registered main/worktree and fallback roots", () => {
    const ws1 = makeWorkspace({ id: "ws-1", name: "pamu" });
    const expectedMain = deriveExecutionRootContext({
      workspace: ws1,
      thread: null,
    });
    if (!expectedMain) throw new Error("expected derived main context");
    expect(
      deriveCommandTargetExecutionRoot(
        {
          workspaceId: "ws-1",
          worktreePath: null,
          rootKey: "ws-1::main",
          workspaceName: "pamu",
        },
        [ws1],
      ),
    ).toEqual(expectedMain);

    const unregistered = deriveCommandTargetExecutionRoot(
      {
        workspaceId: "ws-x",
        worktreePath: "/wt/feat-x",
        rootKey: "ws-x::wt::/wt/feat-x",
        workspaceName: "Temp",
      },
      [ws1],
    );
    expect(unregistered).toMatchObject({
      workspaceId: "ws-x",
      workspaceName: "Temp",
      worktreePath: "/wt/feat-x",
      executionPath: "/wt/feat-x",
      isWorktree: true,
    });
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

  test("returns the original path unchanged when maxLength is below 10", () => {
    const longPath =
      "C:\\Users\\Developer\\Workspaces\\Organization\\SuperLongProjectName";
    expect(truncatePathMiddle(longPath, 9)).toBe(longPath);
    expect(truncatePathMiddle(longPath, 0)).toBe(longPath);
  });
});
