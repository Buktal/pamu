/**
 * Unit tests for `activateChildThread`:
 * - `THREADS_QUERY_KEY` cache prepend and duplicate ID deduplication
 * - unconditional thread invalidation and conditional workspace invalidation
 * - navigation selection of child thread and workspace
 * - worktree bootstrap dispatch and `workspaceName` fallback chain
 * - structural compatibility with `ForkThreadResult` and `RewindThreadResult`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  ForkThreadResult,
  RewindThreadResult,
  Thread,
  Workspace,
  WorktreeBootstrapSummary,
} from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import {
  activateChildThread,
  type ChildThreadActivationResult,
} from "@/features/threads/childThreadActivation";
import {
  THREADS_QUERY_KEY,
  useNavigationStore,
  useWorkbenchSyncStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";

const SAMPLE_BOOTSTRAP: WorktreeBootstrapSummary = {
  copiedIncludeFiles: [".env.local"],
  skippedIncludeFilesCount: 0,
  truncatedByFileLimit: false,
  truncatedByByteLimit: false,
  setupHook: { command: "bun install", autoRunEnabled: true },
  setupDiagnostic: null,
};

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-child",
    workspaceId: "ws-1",
    workspace: "/repos/pamu",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "codex",
      instanceId: "codex-default",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "codex-default",
    instanceDisplayName: "Codex",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Child thread",
    isTitleLocked: false,
    nativeSessionId: "native-child",
    forkedFromThreadId: "thread-parent",
    forkedFromTurnId: "turn-1",
    forkedFromTurnOrdinal: 1,
    sideChatParentThreadId: null,
    importSourceProviderId: null,
    isImportHistoryTruncated: false,
    importedAt: null,
    contextUsage: null,
    isContextUsagePending: false,
    permissionMode: "ask",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-1",
    name: "Cached Workspace Name",
    path: "/repos/pamu",
    isGitRepo: true,
    available: true,
    gitBranch: "main",
    lastOpenedAt: 1_700_000_000_000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
    ...overrides,
  };
}

function clearPendingWorktreeBootstrap(): void {
  const pending = useWorkbenchSyncStore.getState().pendingWorktreeBootstrap;
  if (pending) {
    useWorkbenchSyncStore
      .getState()
      .consumePendingWorktreeBootstrap(pending.seq);
  }
}

describe("activateChildThread", () => {
  afterEach(() => {
    clearPendingWorktreeBootstrap();
    useNavigationStore.getState().selectThread(null, null);
  });

  test("prepends child thread, deduplicates existing IDs, invalidates only threads when no worktree is created, and selects thread", () => {
    const queryClient = new QueryClient();
    const parent = makeThread({ id: "thread-parent", title: "Parent" });
    const staleChild = makeThread({ id: "thread-child", title: "Stale child" });
    const freshChild = makeThread({ id: "thread-child", title: "Fresh child" });
    queryClient.setQueryData<Thread[]>(THREADS_QUERY_KEY, [parent, staleChild]);

    const invalidatedKeys: unknown[][] = [];
    const originalInvalidate = queryClient.invalidateQueries.bind(queryClient);
    queryClient.invalidateQueries = ((filters) => {
      if (filters?.queryKey) {
        invalidatedKeys.push([...filters.queryKey]);
      }
      return originalInvalidate(filters);
    }) as QueryClient["invalidateQueries"];

    const result: ChildThreadActivationResult = {
      thread: freshChild,
      createdWorktree: false,
      worktreeBootstrap: null,
    };

    activateChildThread(result, queryClient);

    const cached = queryClient.getQueryData<Thread[]>(THREADS_QUERY_KEY) ?? [];
    expect(cached.map((entry) => entry.id)).toEqual([
      "thread-child",
      "thread-parent",
    ]);
    expect(cached[0]?.title).toBe("Fresh child");
    expect(invalidatedKeys).toEqual([[...THREADS_QUERY_KEY]]);

    const nav = useNavigationStore.getState();
    expect(nav.activeThreadId).toBe("thread-child");
    expect(nav.activeWorkspaceId).toBe("ws-1");
    expect(
      useWorkbenchSyncStore.getState().pendingWorktreeBootstrap,
    ).toBeNull();
  });

  test("initializes THREADS_QUERY_KEY cache when empty and invalidates workspaces when createdWorktree is true", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<Workspace[]>(WORKSPACES_QUERY_KEY, [
      makeWorkspace({ id: "ws-1", name: "Pamu Repo" }),
    ]);

    const invalidatedKeys: unknown[][] = [];
    const originalInvalidate = queryClient.invalidateQueries.bind(queryClient);
    queryClient.invalidateQueries = ((filters) => {
      if (filters?.queryKey) {
        invalidatedKeys.push([...filters.queryKey]);
      }
      return originalInvalidate(filters);
    }) as QueryClient["invalidateQueries"];

    const child = makeThread({
      id: "thread-wt",
      workspaceId: "ws-1",
      worktreePath: "/repos/pamu/.worktrees/wt-1",
      worktreeBranch: "pamu/wt-1",
    });

    activateChildThread(
      {
        thread: child,
        createdWorktree: true,
        worktreeBootstrap: SAMPLE_BOOTSTRAP,
      },
      queryClient,
    );

    const cached = queryClient.getQueryData<Thread[]>(THREADS_QUERY_KEY) ?? [];
    expect(cached.map((entry) => entry.id)).toEqual(["thread-wt"]);
    expect(invalidatedKeys).toEqual([
      [...THREADS_QUERY_KEY],
      [...WORKSPACES_QUERY_KEY],
    ]);

    const pending = useWorkbenchSyncStore.getState().pendingWorktreeBootstrap;
    expect(pending?.workspaceId).toBe("ws-1");
    expect(pending?.workspaceName).toBe("Pamu Repo");
    expect(pending?.worktreePath).toBe("/repos/pamu/.worktrees/wt-1");
    expect(pending?.bootstrap).toEqual(SAMPLE_BOOTSTRAP);
  });

  test("resolves worktree bootstrap workspaceName from thread.workspace basename and falls back to workspaceId", () => {
    const queryClient = new QueryClient();

    activateChildThread(
      {
        thread: makeThread({
          id: "thread-win",
          workspaceId: "ws-win",
          workspace: "C:\\Users\\dev\\my-project\\",
          worktreePath: "C:\\Users\\dev\\.worktrees\\wt-win",
        }),
        createdWorktree: true,
        worktreeBootstrap: SAMPLE_BOOTSTRAP,
      },
      queryClient,
    );
    expect(
      useWorkbenchSyncStore.getState().pendingWorktreeBootstrap?.workspaceName,
    ).toBe("my-project");
    clearPendingWorktreeBootstrap();

    activateChildThread(
      {
        thread: makeThread({
          id: "thread-fallback-id",
          workspaceId: "ws-fallback",
          workspace: "///",
          worktreePath: "/tmp/wt-fallback",
        }),
        createdWorktree: true,
        worktreeBootstrap: SAMPLE_BOOTSTRAP,
      },
      queryClient,
    );
    expect(
      useWorkbenchSyncStore.getState().pendingWorktreeBootstrap?.workspaceName,
    ).toBe("ws-fallback");
  });

  test("skips worktree bootstrap when workspaceId, worktreePath, or worktreeBootstrap is missing", () => {
    const queryClient = new QueryClient();

    activateChildThread(
      {
        thread: makeThread({
          id: "thread-no-ws",
          workspaceId: null,
          worktreePath: "/tmp/wt-1",
        }),
        createdWorktree: true,
        worktreeBootstrap: SAMPLE_BOOTSTRAP,
      },
      queryClient,
    );
    expect(
      useWorkbenchSyncStore.getState().pendingWorktreeBootstrap,
    ).toBeNull();

    activateChildThread(
      {
        thread: makeThread({
          id: "thread-no-path",
          workspaceId: "ws-1",
          worktreePath: null,
        }),
        createdWorktree: true,
        worktreeBootstrap: SAMPLE_BOOTSTRAP,
      },
      queryClient,
    );
    expect(
      useWorkbenchSyncStore.getState().pendingWorktreeBootstrap,
    ).toBeNull();

    activateChildThread(
      {
        thread: makeThread({
          id: "thread-no-summary",
          workspaceId: "ws-1",
          worktreePath: "/tmp/wt-2",
        }),
        createdWorktree: true,
        worktreeBootstrap: null,
      },
      queryClient,
    );
    expect(
      useWorkbenchSyncStore.getState().pendingWorktreeBootstrap,
    ).toBeNull();
  });

  test("accepts both ForkThreadResult and RewindThreadResult structurally", () => {
    const queryClient = new QueryClient();

    const forkResult: ForkThreadResult = {
      thread: makeThread({ id: "thread-fork" }),
      sourceThreadId: "thread-src",
      sourceTurnId: "turn-1",
      sourceTurnOrdinal: 1,
      createdWorktree: false,
      worktreeBootstrap: null,
    };
    activateChildThread(forkResult, queryClient);
    expect(useNavigationStore.getState().activeThreadId).toBe("thread-fork");

    const rewindResult: RewindThreadResult = {
      thread: makeThread({ id: "thread-rewind" }),
      sourceThreadId: "thread-src",
      targetTurnId: "turn-2",
      sourceTurnId: "turn-1",
      sourceTurnOrdinal: 1,
      createdWorktree: false,
      worktreeBootstrap: null,
      restoreResult: null,
      stagedAttachments: [],
      skippedAttachmentCount: 0,
    };
    activateChildThread(rewindResult, queryClient);
    expect(useNavigationStore.getState().activeThreadId).toBe("thread-rewind");
  });
});
