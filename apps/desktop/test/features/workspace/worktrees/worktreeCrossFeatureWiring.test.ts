/**
 * Cross-feature integration tests verifying the live `workbenchSyncStore` + `shellLifecycleCoordinator`
 * wiring between worktree entry points (TitleBar workspace popover & Home Worktree composer) and
 * (`ManagedWorktreesDialog` store, shell modal predicate, and "New session here" handoff):
 * 1. TitleBar `requestOpenManageWorktrees` opens `ManagedWorktreesDialog` via `shellLifecycleCoordinator`
 *    and fetches live managed worktrees via `DesktopTransport`.
 * 2. Dialog "New session here" (`requestStartThreadInWorktree`) switches navigation to Home for the
 *    target workspace and pre-selects Worktree ON + `mode: "existing"` for both already-mounted Home
 *    subscribers and freshly mounted Home views.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  ManagedWorktreeInfo,
  ManagedWorktreeListResult,
} from "@pamu/contracts";
import {
  resetAppStateForTests,
  startShellLifecycleForTests,
} from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import { useWorkspaceFilePreviewStore } from "@/features/workspace/file-preview";
import {
  buildThreadWorktreeStrategy,
  type HomeWorktreeSelection,
} from "@/features/workspace/worktree-creation";
import { useManagedWorktreesDialogStore } from "@/features/workspace/worktree-manage";
import {
  isBlockingModalOpen,
  useNavigationStore,
  useWorkbenchSyncStore,
} from "@/state";

// Builds one deterministic ManagedWorktreeInfo fixture for cross-feature wiring assertions.
function makeWorktree(
  overrides: Partial<ManagedWorktreeInfo> = {},
): ManagedWorktreeInfo {
  const bucket = overrides.bucket ?? "cafe1234";
  const path = overrides.path ?? `/data/worktrees/${bucket}/pamu`;
  return {
    workspaceId: "ws-repo-1",
    path,
    executionPath: path,
    executionRootKey: path,
    bucket,
    repoName: "pamu",
    branch: `pamu/${bucket}`,
    headOid: "abcdef1234567890",
    mergeBase: "main",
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
    threads: [],
    activeOperationId: null,
    terminalCount: 0,
    ...overrides,
  };
}

// Builds a ManagedWorktreeListResult payload wrapping the provided worktree items.
function makeListResult(
  workspaceId: string,
  worktrees: ManagedWorktreeInfo[],
): ManagedWorktreeListResult {
  return {
    workspaceId,
    isGitRepo: true,
    worktrees,
  };
}

afterEach(() => {
  resetAppStateForTests();
  useManagedWorktreesDialogStore.getState().closeDialog();
  useWorkspaceFilePreviewStore.setState({ byRoot: {} });
});

describe("Cross-feature Worktree UI wiring", () => {
  test("TitleBar 'Manage Worktrees...' request opens ManagedWorktreesDialog via shellLifecycleCoordinator and loads live entries", async () => {
    const wt = makeWorktree({ workspaceId: "ws-repo-1", bucket: "a1b2c3d4" });
    const listedWorkspaceIds: string[] = [];

    installTestTransports({
      agent: {
        listManagedWorktrees: async (workspaceId) => {
          listedWorkspaceIds.push(workspaceId);
          return makeListResult(workspaceId, [wt]);
        },
      },
    });

    const disposeLifecycle = startShellLifecycleForTests();

    try {
      expect(useManagedWorktreesDialogStore.getState().open).toBe(false);
      expect(isBlockingModalOpen()).toBe(false);

      // Request from the TitleBar popover seam through workbenchSyncStore.
      useWorkbenchSyncStore.getState().requestOpenManageWorktrees("ws-repo-1");
      await Promise.resolve();
      await Promise.resolve();

      const state = useManagedWorktreesDialogStore.getState();
      expect(state.open).toBe(true);
      expect(state.workspaceId).toBe("ws-repo-1");
      expect(listedWorkspaceIds).toEqual(["ws-repo-1"]);
      expect(state.list?.worktrees.map((item) => item.path)).toEqual([wt.path]);
      expect(useWorkbenchSyncStore.getState().pendingOpenManageWorktrees).toBe(
        null,
      );
      expect(isBlockingModalOpen()).toBe(false);

      // Closing dialog resets open flag cleanly.
      state.closeDialog();
      expect(useManagedWorktreesDialogStore.getState().open).toBe(false);
    } finally {
      disposeLifecycle();
    }
  });

  test("Dialog 'New session here' request switches Thread view to Home with Worktree ON and existing mode pre-selected", () => {
    const targetPath = "/data/worktrees/deadbeef/pamu";
    useNavigationStore.getState().selectThread("thread-old", "ws-other");
    expect(useNavigationStore.getState().activeThreadId).toBe("thread-old");

    // 1. Navigating from Thread view (HomeView not yet mounted): request switches to Home and buffers handoff.
    useWorkbenchSyncStore
      .getState()
      .requestStartThreadInWorktree("ws-repo-1", targetPath);

    expect(useNavigationStore.getState().activeView).toBe("home");
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-repo-1");
    expect(useNavigationStore.getState().activeThreadId).toBeNull();

    // HomeView mount consumes the buffered handoff and initializes Worktree ON + existing mode.
    const consumedOnMount = useWorkbenchSyncStore
      .getState()
      .consumePendingStartInWorktree("ws-repo-1");
    expect(consumedOnMount).toBe(targetPath);
    const initialSelection: HomeWorktreeSelection = consumedOnMount
      ? { enabled: true, mode: "existing", worktreePath: consumedOnMount }
      : { enabled: false };
    expect(initialSelection).toEqual({
      enabled: true,
      mode: "existing",
      worktreePath: targetPath,
    });
    expect(buildThreadWorktreeStrategy(initialSelection)).toEqual({
      mode: "existing_worktree",
      worktreePath: targetPath,
    });
    // Buffer is consumed exactly once so subsequent fresh Home drafts reset to disabled.
    expect(
      useWorkbenchSyncStore
        .getState()
        .consumePendingStartInWorktree("ws-repo-1"),
    ).toBeNull();

    // 2. While HomeView is already mounted: live store subscriber receives the handoff immediately.
    const liveSelections: HomeWorktreeSelection[] = [];
    const unsub = useWorkbenchSyncStore.subscribe((next, prev) => {
      const pending = next.pendingStartInWorktree;
      if (!pending || pending === prev.pendingStartInWorktree) return;
      const consumed = useWorkbenchSyncStore
        .getState()
        .consumePendingStartInWorktree(pending.workspaceId);
      if (!consumed) return;
      liveSelections.push({
        enabled: true,
        mode: "existing",
        worktreePath: consumed,
      });
    });
    try {
      const secondPath = "/data/worktrees/feedface/pamu";
      useWorkbenchSyncStore
        .getState()
        .requestStartThreadInWorktree("ws-repo-1", secondPath);
      expect(liveSelections).toEqual([
        {
          enabled: true,
          mode: "existing",
          worktreePath: secondPath,
        },
      ]);
    } finally {
      unsub();
    }
  });

  test("discards stale removeManagedWorktree error/state when dialog is closed and reopened for another workspace", async () => {
    const wtA = makeWorktree({ workspaceId: "ws-a", bucket: "aaaa1111" });
    const wtB = makeWorktree({ workspaceId: "ws-b", bucket: "bbbb2222" });
    let rejectRemoveA!: (err: Error) => void;

    installTestTransports({
      agent: {
        listManagedWorktrees: async (workspaceId) =>
          makeListResult(workspaceId, workspaceId === "ws-a" ? [wtA] : [wtB]),
        removeManagedWorktree: () =>
          new Promise((_resolve, reject) => {
            rejectRemoveA = reject;
          }),
      },
    });

    await useManagedWorktreesDialogStore.getState().openDialog("ws-a");
    useManagedWorktreesDialogStore.getState().requestRemove(wtA);
    const removePromise = useManagedWorktreesDialogStore
      .getState()
      .confirmRemove();
    expect(useManagedWorktreesDialogStore.getState().removing).toBe(true);

    // Close and reopen for workspace B while workspace A removal is still in flight.
    useManagedWorktreesDialogStore.getState().closeDialog();
    await useManagedWorktreesDialogStore.getState().openDialog("ws-b");
    expect(useManagedWorktreesDialogStore.getState().workspaceId).toBe("ws-b");

    rejectRemoveA(new Error("ws-a removal failed"));
    await removePromise;

    const stateB = useManagedWorktreesDialogStore.getState();
    expect(stateB.open).toBe(true);
    expect(stateB.workspaceId).toBe("ws-b");
    expect(stateB.removing).toBe(false);
    expect(stateB.confirmTarget).toBeNull();
    expect(stateB.rowErrors).toEqual({});
    expect(stateB.list?.worktrees.map((w) => w.path)).toEqual([wtB.path]);
  });
});
