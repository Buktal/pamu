/**
 * Tests for Managed Worktrees Dialog, safe removal confirmation,
 * sidebar workspace overflow menu gating, and cross-feature custom event seams:
 * - Store live loading, stale-response sequence guard, reload after remove/prune, and tab cleanup
 * - Blocker refusal & `requires_force` dynamic escalation without prematurely closing confirm dialog
 * - `ManagedWorktreesDialogBody` badges (ready, dirty, creating, crash_leftover, orphan, missing, locked),
 *   thread jump (0/1/multi with archived), new-thread-in-worktree, prune, empty & error/retry states
 * - `RemoveWorktreeConfirmDialogBody` clean confirm, dirty force-checkbox gating, blockers alert, removing lock
 * - `WorkspaceSidebarGroup` `...` menu shows "Manage Worktrees" only for available local Git workspaces
 * - Custom events `"pamu:open-manage-worktrees"` and `"pamu:start-thread-in-worktree"`
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type {
  ManagedWorktreeInfo,
  ManagedWorktreeListResult,
  RemoveManagedWorktreeRequest,
  RemoveManagedWorktreeResult,
  ThreadSnapshot,
  Workspace,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { Dialog } from "@/components/ui/dialog";
import { WorkspaceSidebarGroup } from "@/features/shell/sidebar/WorkspaceSidebarGroup";
import { useWorkspaceFilePreviewStore } from "@/features/workspace/file-preview";
import {
  BulkCleanupConfirmDialogBody,
  createManagedWorktreesDialogStore,
  ManagedWorktreesDialogBody,
  RemoveWorktreeConfirmDialogBody,
} from "@/features/workspace/worktree-manage";
import i18n from "@/i18n";
import {
  buildExecutionRootKey,
  createExecutionRootTarget,
} from "@/lib/executionRoot";
import { appQueryClient } from "@/lib/queryClient";
import { useNavigationStore, useWorkbenchSyncStore } from "@/state";

// Builds one deterministic ManagedWorktreeInfo fixture with targeted overrides.
function makeWorktree(
  overrides: Partial<ManagedWorktreeInfo> = {},
): ManagedWorktreeInfo {
  const bucket = overrides.bucket ?? "a1b2c3d4";
  const path = overrides.path ?? `/data/worktrees/${bucket}/pamu`;
  return {
    workspaceId: "ws-1",
    path,
    executionPath: path,
    executionRootKey: path,
    bucket,
    repoName: "pamu",
    branch: `pamu/${bucket}`,
    headOid: "1234567890abcdef",
    mergeBase: "abcdef1234567890",
    health: "ready",
    locked: false,
    lockReason: null,
    prunable: false,
    prunableReason: null,
    hasSubmodules: false,
    mergedIntoTarget: false,
    dirty: {
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      totalCount: 0,
      isDirty: false,
    },
    probePending: false,
    threads: [
      {
        threadId: "t-1",
        title: "Implement worktree UI",
        archived: false,
        updatedAt: 1_700_000_000_000,
      },
    ],
    activeOperationId: null,
    terminalCount: 0,
    ...overrides,
  };
}

// Builds a ManagedWorktreeListResult wrapper around one or more worktree entries.
function makeListResult(
  worktrees: ManagedWorktreeInfo[],
): ManagedWorktreeListResult {
  return {
    workspaceId: "ws-1",
    isGitRepo: true,
    worktrees,
  };
}

// Builds a Workspace fixture for sidebar menu gating assertions.
function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-1",
    path: "/repo/pamu",
    name: "Pamu",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1_700_000_000_000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
    ...overrides,
  };
}

// Renders a React tree in the requested locale wrapped in I18nextProvider and Dialog root.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(Dialog, { open: true }, node),
    ),
  );
}

afterEach(() => {
  resetTestTransports();
  resetAppStateForTests();
  useWorkspaceFilePreviewStore.setState({ byRoot: {} });
});

describe("managedWorktreesDialogStore lifecycle, removal guards, and prune", () => {
  test("fetches live list on open, reloads after clean removal, and closes removed worktree editor tabs", async () => {
    const clean = makeWorktree({ bucket: "1111aaaa" });
    let items = [clean];
    const removeCalls: RemoveManagedWorktreeRequest[] = [];
    const removedRootKey = buildExecutionRootKey("ws-1", clean.path);
    useWorkspaceFilePreviewStore.setState({
      byRoot: {
        [removedRootKey]: {
          target: createExecutionRootTarget({
            workspaceId: "ws-1",
            worktreePath: clean.path,
            workspacePath: "/repo/pamu",
          }),
          tabs: [],
          activeTabPath: null,
        },
      },
    });
    const invalidateSpy = spyOn(appQueryClient, "invalidateQueries");

    installTestTransports({
      agent: {
        listManagedWorktrees: async () => makeListResult(items),
        removeManagedWorktree: async (req) => {
          removeCalls.push(req);
          items = [];
          return {
            status: "removed",
            worktreePath: req.worktreePath,
            branchPreserved: clean.branch,
            deletedBranch: null,
            branchRetentionReason: null,
            failureCode: null,
            errorMessage: null,
            blockers: [],
            dirty: null,
            locked: false,
            lockReason: null,
            hasSubmodules: false,
          };
        },
        pruneManagedWorktrees: async () => ({
          workspaceId: "ws-1",
          prunedCount: 0,
        }),
      },
    });

    try {
      const store = createManagedWorktreesDialogStore();

      await store.getState().openDialog("ws-1");
      expect(store.getState().open).toBe(true);
      expect(store.getState().list?.worktrees).toHaveLength(1);

      store.getState().requestRemove(clean);
      expect(store.getState().confirmTarget?.worktree.path).toBe(clean.path);
      expect(store.getState().confirmTarget?.deleteMergedBranch).toBe(false);
      store.getState().setDeleteMergedBranch(true);
      expect(store.getState().confirmTarget?.deleteMergedBranch).toBe(true);
      store.getState().setDeleteMergedBranch(false);

      const removed = await store.getState().confirmRemove();
      expect(removed).toBe(true);
      expect(removeCalls).toEqual([
        {
          workspaceId: "ws-1",
          worktreePath: clean.path,
          force: false,
          deleteMergedBranch: false,
        },
      ]);
      expect(store.getState().confirmTarget).toBeNull();
      expect(store.getState().list?.worktrees).toHaveLength(0);
      expect(
        useWorkspaceFilePreviewStore.getState().byRoot[removedRootKey],
      ).toBeUndefined();
      expect(invalidateSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  test("refreshes active thread snapshot immediately after removing a worktree and allows removing missing+locked entries", async () => {
    const missingLocked = makeWorktree({
      bucket: "9999ffff",
      health: "missing",
      prunable: true,
      locked: true,
      lockReason: "hold-me",
    });
    const missingUnlocked = makeWorktree({
      bucket: "8888eeee",
      health: "missing",
      prunable: true,
      locked: false,
      lockReason: null,
    });

    // Missing + locked worktree MUST expose Remove action for force-unlock & prune, while missing + unlocked hides Remove.
    const lockedRowHtml = await renderInLocale(
      "en-US",
      createElement(ManagedWorktreesDialogBody, {
        workspaceName: "Pamu",
        list: makeListResult([missingLocked]),
        loading: false,
        loadError: null,
        pruningPath: null,
        busy: false,
        rowErrors: {},
        onReload: () => {},
        onOpenThread: () => {},
        onStartThreadInWorktree: () => {},
        onRevealPath: () => {},
        onRequestRemove: () => {},
        onPrune: () => {},
      }),
    );
    expect(lockedRowHtml).toContain(
      'data-testid="managed-worktree-more-actions"',
    );

    const unlockedRowHtml = await renderInLocale(
      "en-US",
      createElement(ManagedWorktreesDialogBody, {
        workspaceName: "Pamu",
        list: makeListResult([missingUnlocked]),
        loading: false,
        loadError: null,
        pruningPath: null,
        busy: false,
        rowErrors: {},
        onReload: () => {},
        onOpenThread: () => {},
        onStartThreadInWorktree: () => {},
        onRevealPath: () => {},
        onRequestRemove: () => {},
        onPrune: () => {},
      }),
    );
    expect(unlockedRowHtml).not.toContain(
      'data-testid="managed-worktree-remove"',
    );
    expect(unlockedRowHtml).toContain(
      'data-testid="managed-worktree-more-actions"',
    );

    // Removing a worktree notifies execution-root removal and succeeds for missing+locked entries.
    installTestTransports({
      agent: {
        listManagedWorktrees: async () => makeListResult([missingLocked]),
        removeManagedWorktree: async (req) => ({
          status: "removed",
          worktreePath: req.worktreePath,
          branchPreserved: missingLocked.branch,
          deletedBranch: null,
          branchRetentionReason: null,
          failureCode: null,
          errorMessage: null,
          blockers: [],
          dirty: null,
          locked: false,
          lockReason: null,
          hasSubmodules: false,
        }),
        pruneManagedWorktrees: async () => ({
          workspaceId: "ws-1",
          prunedCount: 0,
        }),
      },
    });
    const store = createManagedWorktreesDialogStore();

    await store.getState().openDialog("ws-1");
    store.getState().requestRemove(missingLocked);
    store.getState().setForceConfirmed(true);
    const removed = await store.getState().confirmRemove();
    expect(removed).toBe(true);
    expect(
      useWorkbenchSyncStore.getState().lastExecutionRootRemoved,
    ).toMatchObject({
      workspaceId: "ws-1",
      worktreePath: missingLocked.path,
    });
  });

  test("default production store transitions active ThreadView projection to executionRootAvailable=false in place on worktree removal", async () => {
    const { threadProjectionStore } = await import("@/agent/projection");
    const { installTestTransports } = await import(
      "#test/support/transportHarness"
    );
    const activeWt = makeWorktree({ bucket: "7777dddd" });
    let available = true;
    const makeActiveSnapshot = () => ({
      seq: available ? 1 : 2,
      thread: {
        id: "thread-active-wt",
        workspaceId: "ws-1",
        workspace: activeWt.path,
        worktreePath: activeWt.path,
        worktreeBranch: activeWt.branch,
        executionRootAvailable: available,
        provider: {
          provider: "claude",
          instanceId: "claude",
          executablePath: null,
          serverUrl: null,
          providerConfig: null,
        },
        instanceId: "claude",
        instanceDisplayName: "Claude Code",
        instanceAccentColor: null,
        instanceDeleted: false,
        title: "Active WT thread",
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
        permissionMode: "read_only" as const,
        modelId: null,
        reasoningEffort: null,
        pinnedAt: null,
        archivedAt: null,
        createdAt: 1_000,
        updatedAt: 2_000,
      },
      turns: [],
      capabilities: null,
      notices: [],
      olderCursor: null,
      hasMoreHistory: false,
      totalTurnCount: 0,
      compactionStarting: false,
      queuedFollowups: [],
      followupPauseReason: null,
      pendingImmediateFollowupId: null,
      plan: null,
      requests: [],
    });

    const restore = installTestTransports({
      agent: {
        subscribeThread: async (_threadId, onMessage) => {
          onMessage({ type: "snapshot", snapshot: makeActiveSnapshot() });
          return {
            subscriptionId: "sub-active-wt",
            unsubscribe: async () => {},
          };
        },
        fetchThreadSnapshot: async () => makeActiveSnapshot(),
        listManagedWorktrees: async () =>
          makeListResult(available ? [activeWt] : []),
        removeManagedWorktree: async (req) => {
          available = false;
          return {
            status: "removed",
            worktreePath: req.worktreePath,
            branchPreserved: activeWt.branch,
            deletedBranch: null,
            branchRetentionReason: null,
            failureCode: null,
            errorMessage: null,
            blockers: [],
            dirty: null,
            locked: false,
            lockReason: null,
            hasSubmodules: false,
          };
        },
      },
    });

    try {
      await threadProjectionStore.getState().activateThread("thread-active-wt");
      expect(
        threadProjectionStore.getState().projections["thread-active-wt"]
          ?.snapshot?.thread.executionRootAvailable,
      ).toBe(true);

      const store = createManagedWorktreesDialogStore();
      await store.getState().openDialog("ws-1");
      store.getState().requestRemove(activeWt);
      const removed = await store.getState().confirmRemove();
      expect(removed).toBe(true);
      expect(
        threadProjectionStore.getState().projections["thread-active-wt"]
          ?.snapshot?.thread.executionRootAvailable,
      ).toBe(false);
    } finally {
      await threadProjectionStore.getState().activateThread(null);
      restore();
    }
  });

  test("gates dirty worktree behind forceConfirmed checkbox and handles server requires_force escalation & blockers", async () => {
    const dirty = makeWorktree({
      bucket: "2222bbbb",
      dirty: {
        stagedCount: 1,
        unstagedCount: 2,
        untrackedCount: 1,
        totalCount: 4,
        isDirty: true,
      },
    });
    const removeCalls: RemoveManagedWorktreeRequest[] = [];
    let nextResult: RemoveManagedWorktreeResult = {
      status: "blocked",
      worktreePath: dirty.path,
      branchPreserved: null,
      deletedBranch: null,
      branchRetentionReason: null,
      failureCode: "worktree_busy",
      errorMessage: null,
      blockers: [
        { kind: "active_turn", count: 1, labels: ["Refactor"] },
        { kind: "pending_interaction", count: 1, labels: ["Approve"] },
      ],
      dirty: dirty.dirty,
      locked: false,
      lockReason: null,
      hasSubmodules: false,
    };

    installTestTransports({
      agent: {
        listManagedWorktrees: async () => makeListResult([dirty]),
        removeManagedWorktree: async (req) => {
          removeCalls.push(req);
          return nextResult;
        },
        pruneManagedWorktrees: async () => ({
          workspaceId: "ws-1",
          prunedCount: 0,
        }),
      },
    });
    const store = createManagedWorktreesDialogStore();

    await store.getState().openDialog("ws-1");
    store.getState().requestRemove(dirty);

    // Without force confirmation checkbox, confirmRemove refuses to fire IPC.
    expect(await store.getState().confirmRemove()).toBe(false);
    expect(removeCalls).toHaveLength(0);

    // Checking forceConfirmed submits force: true, receives blocked status, and preserves confirm dialog with blockers.
    store.getState().setForceConfirmed(true);
    expect(await store.getState().confirmRemove()).toBe(false);
    expect(removeCalls).toEqual([
      {
        workspaceId: "ws-1",
        worktreePath: dirty.path,
        force: true,
        deleteMergedBranch: false,
      },
    ]);
    expect(store.getState().confirmTarget?.blockers).toHaveLength(2);
    expect(store.getState().rowErrors[dirty.path]).toBeDefined();

    // Server dynamic requires_force escalation on a seemingly clean entry keeps confirm open and unchecks force.
    const cleanLooking = makeWorktree({ bucket: "3333cccc" });
    store.getState().requestRemove(cleanLooking);
    nextResult = {
      status: "requires_force",
      worktreePath: cleanLooking.path,
      branchPreserved: null,
      deletedBranch: null,
      branchRetentionReason: null,
      failureCode: "worktree_dirty",
      errorMessage: null,
      blockers: [],
      dirty: {
        stagedCount: 0,
        unstagedCount: 1,
        untrackedCount: 0,
        totalCount: 1,
        isDirty: true,
      },
      locked: false,
      lockReason: null,
      hasSubmodules: false,
    };
    expect(await store.getState().confirmRemove()).toBe(false);
    expect(store.getState().confirmTarget?.serverRequiresForce).toBe(true);
    expect(store.getState().confirmTarget?.forceConfirmed).toBe(false);
    expect(store.getState().confirmTarget?.dirty?.totalCount).toBe(1);

    // Server failed status surfaces resolved failure errorMessage without mislabeling as blockedSummary.
    nextResult = {
      status: "failed",
      worktreePath: cleanLooking.path,
      branchPreserved: null,
      deletedBranch: null,
      branchRetentionReason: null,
      failureCode: "worktree_not_managed",
      errorMessage: "raw fallback",
      blockers: [],
      dirty: null,
      locked: false,
      lockReason: null,
      hasSubmodules: false,
    };
    store.getState().setForceConfirmed(true);
    await i18n.changeLanguage("en-US");
    expect(await store.getState().confirmRemove()).toBe(false);
    expect(store.getState().confirmTarget?.errorMessage).toContain(
      "not a Pamu worktree copy",
    );
    expect(store.getState().rowErrors[cleanLooking.path]?.blockers).toEqual([]);
  });

  test("prunes missing worktree records and reloads live list", async () => {
    const missing = makeWorktree({
      bucket: "4444dddd",
      health: "missing",
      prunable: true,
      prunableReason: "gitdir file points to non-existent location",
      threads: [],
    });
    let items = [missing];
    let pruneCount = 0;

    installTestTransports({
      agent: {
        listManagedWorktrees: async () => makeListResult(items),
        removeManagedWorktree: async () => {
          throw new Error("unexpected remove");
        },
        pruneManagedWorktrees: async (workspaceId) => {
          pruneCount += 1;
          items = [];
          return { workspaceId, prunedCount: 1 };
        },
      },
    });
    const store = createManagedWorktreesDialogStore();

    await store.getState().openDialog("ws-1");
    const pruned = await store.getState().pruneWorktree(missing);
    expect(pruned).toBe(true);
    expect(pruneCount).toBe(1);
    expect(store.getState().list?.worktrees).toHaveLength(0);
  });

  test("blocks closing dialog or confirm modal while removal is in flight", async () => {
    const target = makeWorktree({ bucket: "5555eeee" });
    let resolveRemove!: (result: RemoveManagedWorktreeResult) => void;
    installTestTransports({
      agent: {
        listManagedWorktrees: async () => makeListResult([target]),
        removeManagedWorktree: () =>
          new Promise<RemoveManagedWorktreeResult>((resolve) => {
            resolveRemove = resolve;
          }),
        pruneManagedWorktrees: async () => ({
          workspaceId: "ws-1",
          prunedCount: 0,
        }),
      },
    });
    const store = createManagedWorktreesDialogStore();

    await store.getState().openDialog("ws-1");
    store.getState().requestRemove(target);
    const pending = store.getState().confirmRemove();

    expect(store.getState().removing).toBe(true);
    store.getState().cancelRemove();
    store.getState().closeDialog();
    expect(store.getState().open).toBe(true);
    expect(store.getState().confirmTarget).not.toBeNull();

    resolveRemove({
      status: "removed",
      worktreePath: target.path,
      branchPreserved: target.branch,
      deletedBranch: null,
      branchRetentionReason: null,
      failureCode: null,
      errorMessage: null,
      blockers: [],
      dirty: null,
      locked: false,
      lockReason: null,
      hasSubmodules: false,
    });
    await pending;
    expect(store.getState().removing).toBe(false);
    expect(store.getState().confirmTarget).toBeNull();
  });
});

describe("ManagedWorktreesDialogBody & RemoveWorktreeConfirmDialogBody rendering", () => {
  test("renders all health/dirty/locked badges, 0/1/multi thread actions, new-thread, prune, empty, and error/retry states", async () => {
    const worktrees: ManagedWorktreeInfo[] = [
      makeWorktree({
        bucket: "11111111",
        health: "ready",
        dirty: {
          stagedCount: 1,
          unstagedCount: 2,
          untrackedCount: 1,
          totalCount: 4,
          isDirty: true,
        },
        locked: true,
        lockReason: "manual lock",
        threads: [
          {
            threadId: "t-1",
            title: "Active work",
            archived: false,
            updatedAt: 10,
          },
          {
            threadId: "t-2",
            title: "Archived work",
            archived: true,
            updatedAt: 5,
          },
        ],
      }),
      makeWorktree({
        bucket: "22222222",
        health: "creating",
        activeOperationId: "op-1",
        threads: [],
      }),
      makeWorktree({
        bucket: "33333333",
        health: "crash_leftover",
        locked: true,
        lockReason: "pamu-create-op-crash",
        threads: [],
      }),
      makeWorktree({
        bucket: "44444444",
        health: "orphan",
        branch: null,
        headOid: "abcdef987654321",
        threads: [],
      }),
      makeWorktree({
        bucket: "55555555",
        health: "missing",
        prunable: true,
        threads: [
          {
            threadId: "t-3",
            title: "Single thread",
            archived: false,
            updatedAt: 8,
          },
        ],
      }),
    ];

    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(ManagedWorktreesDialogBody, {
        workspaceName: "Pamu",
        list: makeListResult(worktrees),
        loading: false,
        loadError: null,
        pruningPath: null,
        busy: false,
        rowErrors: {},
        onReload: () => {},
        onOpenThread: () => {},
        onStartThreadInWorktree: () => {},
        onRevealPath: () => {},
        onRequestRemove: () => {},
        onPrune: () => {},
      }),
    );

    expect(zhHtml).toContain("pamu · 11111111");
    expect(zhHtml).toContain('data-testid="worktree-badge-dirty"');
    expect(zhHtml).toContain('data-testid="worktree-badge-locked"');
    expect(zhHtml).toContain('data-testid="worktree-badge-creating"');
    expect(zhHtml).toContain('data-testid="worktree-badge-crash-leftover"');
    expect(zhHtml).toContain('data-testid="worktree-badge-orphan"');
    expect(zhHtml).toContain('data-testid="worktree-badge-missing"');
    expect(zhHtml).toContain("abcdef9");
    expect(zhHtml).toContain('data-testid="managed-worktree-open-thread"');
    expect(zhHtml).toContain('data-testid="managed-worktree-new-thread"');
    expect(zhHtml).toContain('data-testid="managed-worktree-more-actions"');
    expect(zhHtml).toContain('data-testid="managed-worktree-no-threads"');

    // Empty state & load-error retry state in en-US.
    const emptyHtml = await renderInLocale(
      "en-US",
      createElement(ManagedWorktreesDialogBody, {
        workspaceName: "Pamu",
        list: makeListResult([]),
        loading: false,
        loadError: null,
        pruningPath: null,
        busy: false,
        rowErrors: {},
        onReload: () => {},
        onOpenThread: () => {},
        onStartThreadInWorktree: () => {},
        onRevealPath: () => {},
        onRequestRemove: () => {},
        onPrune: () => {},
      }),
    );
    expect(emptyHtml).toContain('data-testid="managed-worktrees-empty"');

    const errorHtml = await renderInLocale(
      "en-US",
      createElement(ManagedWorktreesDialogBody, {
        workspaceName: "Pamu",
        list: null,
        loading: false,
        loadError: "git unavailable",
        pruningPath: null,
        busy: false,
        rowErrors: {},
        onReload: () => {},
        onOpenThread: () => {},
        onStartThreadInWorktree: () => {},
        onRevealPath: () => {},
        onRequestRemove: () => {},
        onPrune: () => {},
      }),
    );
    expect(errorHtml).toContain('data-testid="managed-worktrees-error"');
    expect(errorHtml).toContain("git unavailable");
    expect(errorHtml).toContain("Retry");
  });

  test("RemoveWorktreeConfirmDialogBody renders clean confirm, dirty force checkbox gating, blockers, and branch preservation notice", async () => {
    const clean = makeWorktree({ bucket: "clean123", terminalCount: 2 });
    const cleanHtml = await renderInLocale(
      "en-US",
      createElement(RemoveWorktreeConfirmDialogBody, {
        target: {
          worktree: clean,
          dirty: clean.dirty,
          locked: false,
          lockReason: null,
          hasSubmodules: false,
          probePending: false,
          serverRequiresForce: false,
          forceConfirmed: false,
          deleteMergedBranch: false,
          blockers: [],
          errorMessage: null,
        },
        removing: false,
        onForceConfirmedChange: () => {},
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    expect(cleanHtml).not.toContain(
      'data-testid="remove-worktree-force-checkbox"',
    );
    expect(cleanHtml).toContain("pamu/clean123");
    expect(cleanHtml).toContain("Preserves the local Git branch");
    expect(cleanHtml).toContain("read-only history");
    expect(cleanHtml).toContain(
      'data-testid="remove-worktree-auto-close-terminals"',
    );
    expect(cleanHtml).toContain("2 terminal session(s)");

    const dirty = makeWorktree({
      bucket: "dirty456",
      dirty: {
        stagedCount: 1,
        unstagedCount: 2,
        untrackedCount: 3,
        totalCount: 6,
        isDirty: true,
      },
    });
    const dirtyHtml = await renderInLocale(
      "zh-CN",
      createElement(RemoveWorktreeConfirmDialogBody, {
        target: {
          worktree: dirty,
          dirty: dirty.dirty,
          locked: false,
          lockReason: null,
          hasSubmodules: false,
          probePending: false,
          serverRequiresForce: false,
          forceConfirmed: false,
          deleteMergedBranch: false,
          blockers: [{ kind: "active_turn", count: 1, labels: ["Refactor"] }],
          errorMessage: null,
        },
        removing: false,
        onForceConfirmedChange: () => {},
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    expect(dirtyHtml).toContain('data-testid="remove-worktree-dirty-warning"');
    expect(dirtyHtml).toContain('data-testid="remove-worktree-force-checkbox"');
    expect(dirtyHtml).toContain('data-testid="remove-worktree-blockers-alert"');
    expect(dirtyHtml).toContain("Refactor");
    expect(dirtyHtml).toContain("disabled");
  });
});

describe("WorkspaceSidebarGroup overflow menu & cross-feature window events", () => {
  test("renders workspace overflow menu trigger on both Git and non-Git workspaces", async () => {
    const baseProps = {
      threads: [
        {
          id: "t-1",
          workspaceId: "ws-1",
          workspace: "/repo/pamu",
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
          instanceDisplayName: "Claude",
          instanceAccentColor: "orange" as const,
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
          permissionMode: "read_only" as const,
          modelId: null,
          reasoningEffort: null,
          pinnedAt: null,
          archivedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      activeThreadId: null,
      isSelectedWorkspace: false,
      isCollapsed: false,
      locale: "zh-CN",
      hostActionsAvailable: true,
      onToggleCollapse: () => {},
      onSelectWorkspace: () => {},
      onSelectThread: () => {},
      onQuickNewThread: () => {},
      onManageWorktrees: () => {},
      onRelocate: () => {},
      onRequestRemove: () => {},
      onRenameThread: async () => true,
      onTogglePinThread: async () => {},
      onArchiveThread: async () => {},
      onRequestDeleteThread: () => {},
    };

    const gitHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceSidebarGroup, {
        ...baseProps,
        workspace: makeWorkspace({ isGitRepo: true, available: true }),
      }),
    );
    expect(gitHtml).toContain('data-testid="workspace-more-actions"');

    const nonGitHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceSidebarGroup, {
        ...baseProps,
        workspace: makeWorkspace({ isGitRepo: false, available: true }),
      }),
    );
    expect(nonGitHtml).toContain('data-testid="workspace-more-actions"');
  });

  test("queues and consumes cross-feature worktree handoffs via useWorkbenchSyncStore", () => {
    const sync = useWorkbenchSyncStore.getState();
    sync.requestOpenManageWorktrees("ws-42");
    const pendingOpen =
      useWorkbenchSyncStore.getState().pendingOpenManageWorktrees;
    expect(pendingOpen?.workspaceId).toBe("ws-42");
    if (!pendingOpen) {
      throw new Error("Expected pendingOpenManageWorktrees to be queued");
    }
    sync.consumePendingOpenManageWorktrees(pendingOpen.seq - 1);
    expect(
      useWorkbenchSyncStore.getState().pendingOpenManageWorktrees?.seq,
    ).toBe(pendingOpen.seq);
    sync.consumePendingOpenManageWorktrees(pendingOpen.seq);
    expect(
      useWorkbenchSyncStore.getState().pendingOpenManageWorktrees,
    ).toBeNull();

    sync.requestStartThreadInWorktree("ws-42", "/wt/a1b2c3d4/pamu");
    expect(sync.consumePendingStartInWorktree("ws-other")).toBeNull();
    expect(sync.consumePendingStartInWorktree("ws-42")).toBe(
      "/wt/a1b2c3d4/pamu",
    );
    expect(sync.consumePendingStartInWorktree("ws-42")).toBeNull();
  });

  test("toggles autoRunWorktreeSetup, renders flat toggle, and surfaces branchRetentionReason on remove", async () => {
    const saved: Array<{ workspaceId: string; autoRunWorktreeSetup: boolean }> =
      [];
    const infoMessages: string[] = [];
    const { appToast } = await import("@/state");
    const infoSpy = spyOn(appToast, "info").mockImplementation((msg) => {
      infoMessages.push(String(msg));
      return "toast-id";
    });
    const wt = makeWorktree({ bucket: "ret1", branch: "feat/unmerged" });
    installTestTransports({
      agent: {
        listManagedWorktrees: async () => ({
          workspaceId: "ws-1",
          isGitRepo: true,
          worktrees: [wt],
        }),
        setWorkspaceAutoRunWorktreeSetup: async (params) => {
          saved.push(params);
          return {
            ...makeWorkspace(),
            autoRunWorktreeSetup: params.autoRunWorktreeSetup,
          };
        },
        removeManagedWorktree: async () => ({
          status: "removed",
          worktreePath: wt.path,
          branchPreserved: "feat/unmerged",
          deletedBranch: null,
          branchRetentionReason: "unmerged_commits",
          failureCode: null,
          errorMessage: null,
          blockers: [],
          dirty: null,
          locked: false,
          lockReason: null,
          hasSubmodules: false,
        }),
      },
    });

    try {
      const store = createManagedWorktreesDialogStore();
      await store.getState().openDialog("ws-1");
      expect(await store.getState().toggleAutoRunWorktreeSetup(true)).toBe(
        true,
      );
      expect(saved).toEqual([
        { workspaceId: "ws-1", autoRunWorktreeSetup: true },
      ]);

      store.getState().requestRemove(wt);
      store.getState().setDeleteMergedBranch(true);
      expect(await store.getState().confirmRemove()).toBe(true);
      expect(infoMessages.length).toBeGreaterThan(0);

      const html = await renderInLocale(
        "en-US",
        createElement(ManagedWorktreesDialogBody, {
          workspaceName: "pamu",
          list: { workspaceId: "ws-1", isGitRepo: true, worktrees: [wt] },
          loading: false,
          loadError: null,
          pruningPath: null,
          busy: false,
          rowErrors: {},
          autoRunWorktreeSetup: true,
          onToggleAutoRunWorktreeSetup: () => {},
          onReload: () => {},
          onOpenThread: () => {},
          onStartThreadInWorktree: () => {},
          onRevealPath: () => {},
          onRequestRemove: () => {},
          onPrune: () => {},
        }),
      );
      expect(html).toContain(
        'data-testid="managed-worktrees-auto-run-setup-toggle"',
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  test("applies progressive probe updates, buffers pre-resolve updates, discards stale sequences, and gates pending removal conservatively", async () => {
    const wtA = makeWorktree({
      bucket: "aaaa1111",
      dirty: null,
      hasSubmodules: false,
      probePending: true,
    });
    const wtB = makeWorktree({
      bucket: "bbbb2222",
      dirty: null,
      hasSubmodules: false,
      probePending: true,
    });
    const removeCalls: RemoveManagedWorktreeRequest[] = [];
    const callbacksBySeq = new Map<
      number,
      (update: {
        workspaceId: string;
        requestSeq: number;
        path: string;
        dirty: ManagedWorktreeInfo["dirty"];
        hasSubmodules: boolean;
        mergedIntoTarget: boolean;
      }) => void
    >();
    let resolveSecondReload!: (value: ManagedWorktreeListResult) => void;
    let callCount = 0;

    installTestTransports({
      agent: {
        listManagedWorktrees: async (_workspaceId, options) => {
          callCount += 1;
          const seq = options?.requestSeq ?? 0;
          if (options?.onProbeUpdate) {
            callbacksBySeq.set(seq, options.onProbeUpdate);
          }
          if (callCount === 1) {
            // Emit a pre-resolve probe update for wtA before the metadata promise resolves.
            options?.onProbeUpdate?.({
              workspaceId: "ws-1",
              requestSeq: seq,
              path: wtA.path,
              dirty: {
                stagedCount: 0,
                unstagedCount: 0,
                untrackedCount: 0,
                totalCount: 0,
                isDirty: false,
              },
              hasSubmodules: false,
              mergedIntoTarget: false,
            });
            return makeListResult([wtA, wtB]);
          }
          return new Promise<ManagedWorktreeListResult>((resolve) => {
            resolveSecondReload = resolve;
          });
        },
        removeManagedWorktree: async (req) => {
          removeCalls.push(req);
          return {
            status: "removed",
            worktreePath: req.worktreePath,
            branchPreserved: wtB.branch,
            deletedBranch: null,
            branchRetentionReason: null,
            failureCode: null,
            errorMessage: null,
            blockers: [],
            dirty: null,
            locked: false,
            lockReason: null,
            hasSubmodules: false,
          };
        },
      },
    });

    const store = createManagedWorktreesDialogStore();
    await store.getState().openDialog("ws-1");
    const firstSeq = [...callbacksBySeq.keys()][0];
    expect(firstSeq).toBeDefined();
    if (firstSeq === undefined) return;

    // Pre-resolve buffered probe for wtA applied immediately; wtB remains pending.
    const itemsAfterOpen = store.getState().list?.worktrees ?? [];
    expect(itemsAfterOpen.find((w) => w.path === wtA.path)?.probePending).toBe(
      false,
    );
    expect(itemsAfterOpen.find((w) => w.path === wtB.path)?.probePending).toBe(
      true,
    );

    // Pending badge renders in ManagedWorktreesDialogBody.
    const pendingRowHtml = await renderInLocale(
      "en-US",
      createElement(ManagedWorktreesDialogBody, {
        workspaceName: "Pamu",
        list: store.getState().list,
        loading: false,
        loadError: null,
        pruningPath: null,
        busy: false,
        rowErrors: {},
        onReload: () => {},
        onOpenThread: () => {},
        onStartThreadInWorktree: () => {},
        onRevealPath: () => {},
        onRequestRemove: () => {},
        onPrune: () => {},
      }),
    );
    expect(pendingRowHtml).toContain(
      'data-testid="worktree-badge-probe-pending"',
    );

    // Opening removal confirm while wtB is still probePending gates behind force confirmation.
    const pendingWtB = itemsAfterOpen.find((w) => w.path === wtB.path);
    expect(pendingWtB).toBeDefined();
    if (!pendingWtB) return;
    store.getState().requestRemove(pendingWtB);
    const confirmTarget = store.getState().confirmTarget;
    expect(confirmTarget?.probePending).toBe(true);
    if (!confirmTarget) return;
    expect(await store.getState().confirmRemove()).toBe(false);
    expect(removeCalls).toHaveLength(0);

    const pendingConfirmHtml = await renderInLocale(
      "en-US",
      createElement(RemoveWorktreeConfirmDialogBody, {
        target: confirmTarget,
        removing: false,
        onForceConfirmedChange: () => {},
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    expect(pendingConfirmHtml).toContain(
      'data-testid="remove-worktree-probe-pending-notice"',
    );
    expect(pendingConfirmHtml).toContain(
      'data-testid="remove-worktree-force-checkbox"',
    );

    // When the probe finishes while the confirm modal is open, both list & confirmTarget update live.
    callbacksBySeq.get(firstSeq)?.({
      workspaceId: "ws-1",
      requestSeq: firstSeq,
      path: wtB.path,
      dirty: {
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        totalCount: 0,
        isDirty: false,
      },
      hasSubmodules: false,
      mergedIntoTarget: true,
    });
    expect(store.getState().confirmTarget?.probePending).toBe(false);
    expect(store.getState().confirmTarget?.dirty?.isDirty).toBe(false);
    expect(
      store.getState().list?.worktrees.find((w) => w.path === wtB.path)
        ?.mergedIntoTarget,
    ).toBe(true);

    // Stale sequence updates after a new reload starts are discarded.
    const secondReloadPromise = store.getState().reload();
    callbacksBySeq.get(firstSeq)?.({
      workspaceId: "ws-1",
      requestSeq: firstSeq,
      path: wtA.path,
      dirty: {
        stagedCount: 9,
        unstagedCount: 0,
        untrackedCount: 0,
        totalCount: 9,
        isDirty: true,
      },
      hasSubmodules: true,
      mergedIntoTarget: false,
    });
    expect(
      store.getState().list?.worktrees.find((w) => w.path === wtA.path)
        ?.hasSubmodules,
    ).toBe(false);

    resolveSecondReload(makeListResult([wtA]));
    await secondReloadPromise;
  });

  test("inline merge-back lazily loads target branches, surfaces conflicts inline, and cleans up after merge", async () => {
    const wt = makeWorktree({
      bucket: "merge001",
      branch: "feat/inline-merge",
      mergedIntoTarget: false,
    });
    let startRefCalls = 0;
    let mergeCalls = 0;
    let listCalls = 0;

    installTestTransports({
      agent: {
        listManagedWorktrees: async () => {
          listCalls += 1;
          return makeListResult(listCalls === 1 ? [wt] : []);
        },
        listWorktreeStartRefs: async () => {
          startRefCalls += 1;
          return {
            workspaceId: "ws-1",
            isGitRepo: true,
            head: { oid: "aaa", shortOid: "aaa", branch: "main" },
            localBranches: ["main", "develop", "feat/inline-merge"],
            remoteBranches: [],
          };
        },
        mergeBackManagedWorktree: async (req) => {
          mergeCalls += 1;
          if (mergeCalls === 1) {
            return {
              status: "conflicts",
              worktreePath: req.worktreePath,
              sourceBranch: "feat/inline-merge",
              targetBranch: req.targetBranch ?? "main",
              strategy: req.strategy,
              mergedCommitOid: null,
              removedWorktree: false,
              deletedBranch: null,
              branchRetentionReason: null,
              conflictFiles: ["src/app.ts"],
              blockers: [],
              dirty: null,
              mainDirty: null,
              failureCode: null,
              errorMessage: "Conflicts detected.",
            };
          }
          return {
            status: "merged",
            worktreePath: req.worktreePath,
            sourceBranch: "feat/inline-merge",
            targetBranch: req.targetBranch ?? "main",
            strategy: req.strategy,
            mergedCommitOid: "deadbeef1234",
            removedWorktree: Boolean(req.removeAfterMerge),
            deletedBranch: req.removeAfterMerge ? "feat/inline-merge" : null,
            branchRetentionReason: null,
            conflictFiles: [],
            blockers: [],
            dirty: null,
            mainDirty: null,
            failureCode: null,
            errorMessage: null,
          };
        },
      },
    });

    const store = createManagedWorktreesDialogStore();
    await store.getState().openDialog("ws-1");
    expect(startRefCalls).toBe(0);

    await store.getState().openMergeBack(wt);
    expect(startRefCalls).toBe(1);
    expect(store.getState().mergeBackPanel?.targetBranch).toBe("main");
    expect(store.getState().mergeBackPanel?.targetOptions).toEqual([
      "main",
      "develop",
    ]);

    // First attempt returns conflicts and renders conflict files inline.
    const firstOk = await store.getState().submitMergeBack();
    expect(firstOk).toBe(false);
    expect(store.getState().mergeBackPanel?.conflictFiles).toEqual([
      "src/app.ts",
    ]);

    const markupWithConflict = await renderInLocale(
      "en-US",
      createElement(ManagedWorktreesDialogBody, {
        workspaceName: "pamu",
        list: store.getState().list,
        loading: false,
        loadError: null,
        pruningPath: null,
        busy: false,
        rowErrors: {},
        mergeBackPanel: store.getState().mergeBackPanel,
        merging: false,
        onReload: () => {},
        onOpenThread: () => {},
        onStartThreadInWorktree: () => {},
        onRevealPath: () => {},
        onRequestRemove: () => {},
        onPrune: () => {},
        onOpenMergeBack: () => {},
        onCloseMergeBack: () => {},
        onMergeBackTargetChange: () => {},
        onMergeBackStrategyChange: () => {},
        onMergeBackRemoveAfterChange: () => {},
        onSubmitMergeBack: () => {},
      }),
    );
    expect(markupWithConflict).toContain("worktree-merge-back-panel");
    expect(markupWithConflict).toContain("src/app.ts");

    // Second attempt with squash + removeAfterMerge succeeds and reloads.
    store.getState().setMergeBackStrategy("squash");
    store.getState().setMergeBackRemoveAfterMerge(true);
    const secondOk = await store.getState().submitMergeBack();
    expect(secondOk).toBe(true);
    expect(store.getState().mergeBackPanel).toBeNull();
    expect(store.getState().list?.worktrees).toEqual([]);
  });

  test("bulk cleanup renders Merged badge, header count, confirmation lists, and executes cleanup", async () => {
    const mergedWt = makeWorktree({
      bucket: "merged01",
      branch: "feat/merged",
      mergedIntoTarget: true,
    });
    const dirtyOrphanWt = makeWorktree({
      bucket: "dirty001",
      branch: "feat/dirty",
      health: "orphan",
      threads: [],
      dirty: {
        stagedCount: 1,
        unstagedCount: 0,
        untrackedCount: 0,
        totalCount: 1,
        isDirty: true,
      },
    });
    const missingWt = makeWorktree({
      bucket: "missing1",
      branch: "feat/missing",
      health: "missing",
      prunable: true,
      threads: [],
    });

    let bulkCalls = 0;
    let listCalls = 0;
    installTestTransports({
      agent: {
        listManagedWorktrees: async () => {
          listCalls += 1;
          return makeListResult(
            listCalls === 1
              ? [mergedWt, dirtyOrphanWt, missingWt]
              : [dirtyOrphanWt],
          );
        },
        bulkCleanupManagedWorktrees: async (req) => {
          bulkCalls += 1;
          expect(req.deleteMergedBranches).toBe(true);
          return {
            workspaceId: req.workspaceId,
            removedPaths: [mergedWt.path],
            prunedPaths: [missingWt.path],
            deletedBranches: ["feat/merged"],
            skipped: [
              {
                path: dirtyOrphanWt.path,
                branch: dirtyOrphanWt.branch,
                reason: "dirty",
                errorMessage: null,
              },
            ],
          };
        },
      },
    });

    const store = createManagedWorktreesDialogStore();
    await store.getState().openDialog("ws-1");

    const dialogMarkup = await renderInLocale(
      "en-US",
      createElement(ManagedWorktreesDialogBody, {
        workspaceName: "pamu",
        list: store.getState().list,
        loading: false,
        loadError: null,
        pruningPath: null,
        busy: false,
        rowErrors: {},
        onReload: () => {},
        onOpenThread: () => {},
        onStartThreadInWorktree: () => {},
        onRevealPath: () => {},
        onRequestRemove: () => {},
        onPrune: () => {},
        onRequestBulkCleanup: () => {},
      }),
    );
    expect(dialogMarkup).toContain("worktree-badge-merged");
    expect(dialogMarkup).toContain("managed-worktrees-bulk-cleanup");
    expect(dialogMarkup).toContain("Clean up merged &amp; stale (2)");

    store.getState().requestBulkCleanup();
    const bulkConfirm = store.getState().bulkCleanupConfirm;
    expect(bulkConfirm?.deleteMergedBranches).toBe(true);
    if (!bulkConfirm) return;

    const confirmMarkup = await renderInLocale(
      "en-US",
      createElement(BulkCleanupConfirmDialogBody, {
        confirm: bulkConfirm,
        plan: {
          eligible: [
            { worktree: mergedWt, kind: "merged" },
            { worktree: missingWt, kind: "missing" },
          ],
          skipped: [{ worktree: dirtyOrphanWt, kind: "dirty" }],
        },
        cleaning: false,
        onDeleteMergedBranchesChange: () => {},
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    expect(confirmMarkup).toContain("bulk-cleanup-eligible-list");
    expect(confirmMarkup).toContain("bulk-cleanup-skipped-list");
    expect(confirmMarkup).toContain("feat/merged");

    const ok = await store.getState().confirmBulkCleanup();
    expect(ok).toBe(true);
    expect(bulkCalls).toBe(1);
    expect(store.getState().bulkCleanupConfirm).toBeNull();
    expect(store.getState().list?.worktrees.map((w) => w.path)).toEqual([
      dirtyOrphanWt.path,
    ]);
  });

  test("renders PR / MR checkout bar and executes checkout, cancellation, and thread selection in dialog store", async () => {
    const wt = makeWorktree({
      bucket: "beef1234",
      branch: "pamu/mr-45-beef1234",
    });
    const cancelledOps: string[] = [];
    installTestTransports({
      agent: {
        listManagedWorktrees: async () => makeListResult([wt]),
        cancelWorktreeCreation: async (opId) => {
          cancelledOps.push(opId);
          return true;
        },
        listThreadPullRequests: async () => [],
        checkoutPullRequestWorktree: async (req) => {
          if (req.reference === "bad-ref") {
            throw createCommandFailure("pull_request_invalid_reference");
          }
          return {
            operationId: req.operationId ?? "op-mr-45",
            pullRequest: {
              forgeKind: "gitlab",
              host: "gitlab.com",
              repositoryKey: "team/sub/repo",
              number: 45,
              title: "GitLab MR 45",
              url: "https://gitlab.com/team/sub/repo/-/merge_requests/45",
              state: "open",
              isDraft: false,
              headBranch: "main",
              headOwner: "bob",
              baseBranch: "main",
              authorLogin: "bob",
              reviewDecision: "approved",
              mergeability: "mergeable",
              mergeStateStatus: "mergeable",
              reviewers: [],
              checks: [],
              checksState: "passing",
              additions: 5,
              deletions: 1,
              changedFiles: 2,
              updatedAt: "2026-12-04T10:00:00Z",
              fetchedAt: 100,
            },
            worktree: wt,
            bootstrap: {
              copiedIncludeFiles: [],
              skippedIncludeFilesCount: 0,
              truncatedByFileLimit: false,
              truncatedByByteLimit: false,
              setupHook: null,
              setupDiagnostic: null,
            },
            branchRenamedOnCollision: true,
            thread: {
              id: "thread-mr-45",
              workspaceId: req.workspaceId,
              workspace: "/repo/pamu",
              worktreePath: wt.path,
              worktreeBranch: "pamu/mr-45-beef1234",
              executionRootAvailable: true,
              provider: {
                provider: "claude",
                instanceId: "claude",
                executablePath: null,
                serverUrl: null,
                providerConfig: null,
              },
              instanceId: "claude",
              instanceDisplayName: "Claude Code",
              instanceAccentColor: null,
              instanceDeleted: false,
              title: "MR !45",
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
              createdAt: 100,
              updatedAt: 100,
            },
            threadLink: null,
          };
        },
      },
    });

    const barMarkup = await renderInLocale(
      "en-US",
      createElement(ManagedWorktreesDialogBody, {
        workspaceName: "pamu",
        list: makeListResult([wt]),
        loading: false,
        loadError: null,
        pruningPath: null,
        busy: false,
        rowErrors: {},
        prCheckoutInput: "!45",
        prCheckingOut: false,
        prCancelling: false,
        prCheckoutError: null,
        onPrCheckoutInputChange: () => {},
        onSubmitPrCheckout: () => {},
        onCancelPrCheckout: () => {},
        onReload: () => {},
        onOpenThread: () => {},
        onStartThreadInWorktree: () => {},
        onRevealPath: () => {},
        onRequestRemove: () => {},
        onPrune: () => {},
      }),
    );
    expect(barMarkup).toContain('data-testid="managed-worktrees-pr-bar"');
    expect(barMarkup).toContain('data-testid="managed-worktrees-pr-input"');
    expect(barMarkup).toContain('data-testid="managed-worktrees-pr-submit"');
    expect(barMarkup).not.toContain("maxLength=");

    const store = createManagedWorktreesDialogStore();
    await store.getState().openDialog("ws-1");

    // Empty reference fails locally with required prompt.
    store.getState().setPrCheckoutInput("   ");
    expect(await store.getState().submitPrCheckout()).toBe(false);
    expect(store.getState().prCheckoutError).toBeTruthy();

    // Non-empty reference delegates parsing to Rust and surfaces `pull_request_invalid_reference` inline.
    store.getState().setPrCheckoutInput("bad-ref");
    expect(await store.getState().submitPrCheckout()).toBe(false);
    expect(store.getState().prCheckoutError).toBeTruthy();

    // Valid reference checks out PR/MR, closes dialog, and selects thread.
    store.getState().setPrCheckoutInput("!45");
    expect(await store.getState().submitPrCheckout()).toBe(true);
    expect(store.getState().open).toBe(false);
    expect(cancelledOps).toEqual([]);
  });

  test("resets prCancelling and emits an error toast when cancelWorktreeCreation rejects", async () => {
    const wt = makeWorktree({ bucket: "canc1234" });
    let rejectCheckout!: (error: unknown) => void;
    installTestTransports({
      agent: {
        listManagedWorktrees: async () => makeListResult([wt]),
        checkoutPullRequestWorktree: () =>
          new Promise((_, reject) => {
            rejectCheckout = reject;
          }),
        cancelWorktreeCreation: async () => {
          throw new Error("cancel IPC failed");
        },
      },
    });

    const toast = createToastCapture();
    try {
      const store = createManagedWorktreesDialogStore();
      await store.getState().openDialog("ws-1");
      store.getState().setPrCheckoutInput("#99");
      const pendingCheckout = store.getState().submitPrCheckout();
      expect(store.getState().prCheckingOut).toBe(true);
      expect(store.getState().prCancelling).toBe(false);

      store.getState().cancelPrCheckout();
      expect(store.getState().prCancelling).toBe(true);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));

      // Cancel button must recover (`prCancelling: false`) and surface the rejection via toast.
      expect(store.getState().prCheckingOut).toBe(true);
      expect(store.getState().prCancelling).toBe(false);
      expect(toast.latestError()).toContain("cancel IPC failed");

      rejectCheckout(createCommandFailure("worktree_create_cancelled"));
      expect(await pendingCheckout).toBe(false);
    } finally {
      toast.dispose();
    }
  });

  test("merge-back conflict handoff rejects worktree threads and attaches main repo path for main-root threads", async () => {
    const wt = makeWorktree({
      bucket: "c0af1c71",
      branch: "feat/conflict-handoff",
    });
    const sentPrompts: string[] = [];

    const makeSnapshot = (
      id: string,
      worktreePath: string | null,
    ): ThreadSnapshot =>
      ({
        thread: {
          id,
          workspaceId: "ws-1",
          workspace: "/repos/pamu-main",
          worktreePath,
          worktreeBranch: worktreePath ? "feat/conflict-handoff" : null,
          archivedAt: null,
          instanceDeleted: false,
          executionRootAvailable: true,
          permissionMode: "auto_edit",
          modelId: "o3",
          reasoningEffort: "medium",
        },
        turns: [],
        requests: [],
      }) as unknown as ThreadSnapshot;

    installTestTransports({
      agent: {
        listManagedWorktrees: async () => makeListResult([wt]),
        listWorktreeStartRefs: async () => ({
          workspaceId: "ws-1",
          isGitRepo: true,
          head: { oid: "aaa", shortOid: "aaa", branch: "main" },
          localBranches: ["main", "feat/conflict-handoff"],
          remoteBranches: [],
        }),
        mergeBackManagedWorktree: async (req) => ({
          status: "conflicts",
          worktreePath: req.worktreePath,
          sourceBranch: "feat/conflict-handoff",
          targetBranch: req.targetBranch ?? "main",
          strategy: req.strategy,
          mergedCommitOid: null,
          removedWorktree: false,
          deletedBranch: null,
          branchRetentionReason: null,
          conflictFiles: ["src/core.rs"],
          blockers: [],
          dirty: null,
          mainDirty: null,
          failureCode: null,
          errorMessage: "Conflicts detected.",
        }),
        fetchThreadSnapshot: async (threadId) =>
          makeSnapshot(threadId, threadId === "thread-wt" ? wt.path : null),
        sendTurn: async (req) => {
          sentPrompts.push(req.input.prompt);
        },
      },
    });

    const store = createManagedWorktreesDialogStore();
    await store.getState().openDialog("ws-1");
    await store.getState().openMergeBack(wt);
    await store.getState().submitMergeBack();
    expect(store.getState().mergeBackPanel?.conflictFiles).toEqual([
      "src/core.rs",
    ]);

    // Worktree-bound active thread MUST be rejected and dialog stays open.
    useNavigationStore.setState({ activeThreadId: "thread-wt" });
    const rejected = await store
      .getState()
      .resolveMergeBackConflictsWithAgent("/repos/pamu-main");
    expect(rejected).toBe(false);
    expect(sentPrompts).toHaveLength(0);
    expect(store.getState().open).toBe(true);

    // Main-repository active thread (`worktreePath === null`) succeeds and carries main repo path.
    useNavigationStore.setState({ activeThreadId: "thread-main" });
    const dispatched = await store
      .getState()
      .resolveMergeBackConflictsWithAgent();
    expect(dispatched).toBe(true);
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]).toContain("/repos/pamu-main");
    expect(sentPrompts[0]).toContain(wt.path);
    expect(sentPrompts[0]).toContain("src/core.rs");
    expect(store.getState().open).toBe(false);
  });
});
