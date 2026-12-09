/**
 * Cross-feature integration tests verifying the live event wiring between
 * worktree entry points (TitleBar workspace popover & Home Worktree composer) and
 * (`ManagedWorktreesDialog` store, shell modal predicate, and "New session here" handoff):
 * 1. TitleBar `dispatchOpenManageWorktrees` (`pamu:open-manage-worktrees`) opens
 *    `ManagedWorktreesDialog`, fetches live managed worktrees via `DesktopTransport`,
 *    and activates `isBlockingModalOpen()`.
 * 2. Dialog "New session here" (`dispatchStartThreadInWorktree` -> `pamu:start-thread-in-worktree`)
 *    switches navigation to Home for the target workspace and pre-selects Worktree ON +
 *    `mode: "existing"` for both already-mounted Home subscribers and freshly mounted Home views.
 * 3. Cross-workspace unsaved editor buffers intercept "New session here" before switching workspace.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  ManagedWorktreeInfo,
  ManagedWorktreeListResult,
} from "@pamu/contracts";
import { registerShellModalPredicates } from "@/features/shell/lifecycle/shellRuntime";
import { useWorkspaceFileEditorStore } from "@/features/workspace-pane/file-editor";
import { useUnsavedGuardStore } from "@/features/workspace-pane/unsaved-guard";
import {
  buildThreadWorktreeStrategy,
  consumePendingStartInWorktree,
  dispatchOpenManageWorktrees as dispatchOpenFromTitleBar,
  type HomeWorktreeSelection,
  OPEN_MANAGE_WORKTREES_EVENT,
  START_THREAD_IN_WORKTREE_EVENT,
  subscribeStartThreadInWorktree,
} from "@/features/worktrees/creation";
import {
  dispatchStartThreadInWorktree as dispatchStartFromManageDialog,
  OPEN_MANAGE_WORKTREES_EVENT as MANAGE_OPEN_EVENT,
  START_THREAD_IN_WORKTREE_EVENT as MANAGE_START_EVENT,
  subscribeOpenManageWorktrees,
  useManagedWorktreesDialogStore,
} from "@/features/worktrees/manage";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { isBlockingModalOpen, useNavigationStore } from "@/state";
import { resetAppStateForTests } from "../../support/resetAppState";
import { installTestTransports } from "../../support/transportHarness";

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
    dirty: {
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      totalCount: 0,
      isDirty: false,
    },
    threads: [],
    activeOperationId: null,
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
    workspaceCount: worktrees.length,
    workspaceLimit: 16,
    globalCount: worktrees.length,
    globalLimit: 64,
    worktrees,
  };
}

afterEach(() => {
  resetAppStateForTests();
  useManagedWorktreesDialogStore.getState().closeDialog();
  useUnsavedGuardStore.getState().resetForTests();
  useWorkspaceFileEditorStore.setState({ byRoot: {} });
});

describe("Cross-feature Worktree UI wiring", () => {
  test("TitleBar 'Manage Worktrees...' event opens ManagedWorktreesDialog, loads live entries, and sets blocking modal state", async () => {
    expect(OPEN_MANAGE_WORKTREES_EVENT).toBe(MANAGE_OPEN_EVENT);
    expect(START_THREAD_IN_WORKTREE_EVENT).toBe(MANAGE_START_EVENT);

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

    const disposeModalPredicates = registerShellModalPredicates();
    const disposeDialogListener = subscribeOpenManageWorktrees((wsId) => {
      void useManagedWorktreesDialogStore.getState().openDialog(wsId);
    });

    try {
      expect(useManagedWorktreesDialogStore.getState().open).toBe(false);
      expect(isBlockingModalOpen()).toBe(false);

      // Dispatch from the TitleBar popover seam.
      dispatchOpenFromTitleBar("ws-repo-1");
      await Promise.resolve();
      await Promise.resolve();

      const state = useManagedWorktreesDialogStore.getState();
      expect(state.open).toBe(true);
      expect(state.workspaceId).toBe("ws-repo-1");
      expect(listedWorkspaceIds).toEqual(["ws-repo-1"]);
      expect(state.list?.worktrees.map((item) => item.path)).toEqual([wt.path]);
      expect(isBlockingModalOpen()).toBe(true);

      // Closing dialog releases modal predicate cleanly.
      state.closeDialog();
      expect(isBlockingModalOpen()).toBe(false);
    } finally {
      disposeDialogListener();
      disposeModalPredicates();
    }
  });

  test("Dialog 'New session here' event switches Thread view to Home with Worktree ON and existing mode pre-selected", () => {
    const targetPath = "/data/worktrees/deadbeef/pamu";
    useNavigationStore.getState().selectThread("thread-old", "ws-other");
    expect(useNavigationStore.getState().activeThreadId).toBe("thread-old");

    // 1. Navigating from Thread view (HomeView not yet mounted): event switches to Home and buffers handoff.
    dispatchStartFromManageDialog("ws-repo-1", targetPath);

    expect(useNavigationStore.getState().activeView).toBe("home");
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-repo-1");
    expect(useNavigationStore.getState().activeThreadId).toBeNull();

    // HomeView mount consumes the buffered handoff and initializes Worktree ON + existing mode.
    const consumedOnMount = consumePendingStartInWorktree("ws-repo-1");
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
    expect(consumePendingStartInWorktree("ws-repo-1")).toBeNull();

    // 2. While HomeView is already mounted: live subscriber receives the handoff immediately.
    const liveSelections: HomeWorktreeSelection[] = [];
    const unsub = subscribeStartThreadInWorktree((detail) => {
      const consumed = consumePendingStartInWorktree(detail.workspaceId);
      liveSelections.push({
        enabled: true,
        mode: "existing",
        worktreePath: consumed ?? detail.worktreePath,
      });
    });
    try {
      const secondPath = "/data/worktrees/feedface/pamu";
      dispatchStartFromManageDialog("ws-repo-1", secondPath);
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

  test("Cross-workspace 'New session here' respects unsaved editor buffers before switching workspace", async () => {
    const wt = makeWorktree({ workspaceId: "ws-target", bucket: "99887766" });
    useNavigationStore.getState().selectThread("thread-a", "ws-dirty");

    // Seed one dirty editor buffer in `ws-dirty`.
    installTestTransports({
      agent: {
        readWorkspaceFilePreview: async () => ({
          kind: "text",
          relativePath: "src/app.ts",
          content: "const v = 1;\n",
          revision: "rev-1",
          modifiedUnixMs: 1_000,
          byteLength: 13,
          lineCount: 1,
          truncated: false,
          limitBytes: 8 * 1024 * 1024,
          extension: "ts",
          hasUtf8Bom: false,
          lineEnding: "lf",
        }),
      },
      shell: {
        syncUnsavedBuffers: async () => {},
      },
    });
    const dirtyRootKey = buildExecutionRootKey("ws-dirty", null);
    await useWorkspaceFileEditorStore.getState().openFileTab({
      workspaceId: "ws-dirty",
      workspaceName: "DirtyWS",
      workspacePath: "/repos/dirty",
      worktreePath: null,
      relativePath: "src/app.ts",
    });
    useWorkspaceFileEditorStore
      .getState()
      .enterEditMode(dirtyRootKey, "src/app.ts");
    useWorkspaceFileEditorStore
      .getState()
      .updateDraftContent(dirtyRootKey, "src/app.ts", "const v = 2;\n");

    // Mirrors ManagedWorktreesDialog.handleStartThreadInWorktree through the unsaved guard seam.
    useUnsavedGuardStore.getState().requestWorkspaceSwitch({
      fromWorkspaceId: "ws-dirty",
      toWorkspaceId: wt.workspaceId,
      onProceed: () => {
        useNavigationStore.getState().startNewTask(wt.workspaceId);
        dispatchStartFromManageDialog(wt.workspaceId, wt.path);
      },
    });

    // Guard MUST intercept instead of immediately switching workspace or dispatching handoff.
    expect(useUnsavedGuardStore.getState().prompt?.kind).toBe(
      "switch_workspace",
    );
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-dirty");
    expect(consumePendingStartInWorktree(wt.workspaceId)).toBeNull();

    // Discarding unsaved changes proceeds to Home with target worktree pre-selected.
    await useUnsavedGuardStore.getState().discardAndContinue();
    expect(useNavigationStore.getState().activeView).toBe("home");
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-target");
    expect(consumePendingStartInWorktree("ws-target")).toBe(wt.path);
  });
});
