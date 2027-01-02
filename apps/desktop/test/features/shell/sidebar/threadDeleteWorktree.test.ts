/**
 * Tests for coupled managed worktree removal during single-thread deletion:
 * - Clean exclusive worktree defaults checked (`removeWorktree: true, forceRemoveWorktree: false`)
 * - Dirty/locked exclusive worktree defaults unchecked with warning alert; checking escalates `forceRemoveWorktree: true`
 * - Blocked exclusive worktree disables the checkbox and surfaces active-resource reasons
 * - Non-exclusive thread omits the coupled worktree removal section
 * - `deleteWorkspaceThread` forwards `DeleteThreadOptions` and closes removed worktree previews
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  DeleteThreadOptions,
  ExclusiveWorktreeDeletePreview,
  RemoveManagedWorktreeResult,
  Thread,
  ThreadDeletePreview,
} from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import { installTestTransports } from "#test/support/transportHarness";
import {
  BatchThreadDeleteDialogBody,
  isBatchThreadDeleteConfirmDisabled,
} from "@/components/thread-dialogs/BatchThreadDeleteDialog";
import {
  buildDeleteThreadOptions,
  deriveExclusiveWorktreeDeleteState,
  isThreadDeleteConfirmDisabled,
  resolveThreadDeleteConfirmOptions,
  ThreadDeleteDialogBody,
} from "@/components/thread-dialogs/ThreadDeleteDialog";
import { deleteWorkspaceThread } from "@/features/workspace";
import { useWorkspaceFilePreviewStore } from "@/features/workspace/file-preview";
import i18n from "@/i18n";
import {
  buildExecutionRootKey,
  createExecutionRootTarget,
} from "@/lib/executionRoot";
import { appToast } from "@/state";

// Builds one minimal thread record bound to a managed worktree for delete-dialog tests.
function makeWorktreeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-wt-1",
    workspaceId: "ws-1",
    workspace: "/worktrees/a1b2c3d4/pamu",
    worktreePath: "/worktrees/a1b2c3d4/pamu",
    worktreeBranch: "pamu/a1b2c3d4",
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
    instanceAccentColor: "orange",
    instanceDeleted: false,
    title: "Refactor worktree flow",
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
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

// Builds a base ThreadDeletePreview with optional exclusive worktree metadata.
function makePreview(
  exclusiveWorktree: ExclusiveWorktreeDeletePreview | null,
): ThreadDeletePreview {
  return {
    threadId: "thread-wt-1",
    threadTitle: "Refactor worktree flow",
    provider: "claude",
    localTurnCount: 3,
    hasActiveTurn: false,
    pendingInteractionCount: 0,
    hasNativeSession: false,
    isArchived: false,
    exclusiveWorktree,
  };
}

// Builds an exclusive worktree preview fixture with customizable dirty/blocker/lock flags.
function makeExclusiveWorktree(
  overrides: Partial<ExclusiveWorktreeDeletePreview> = {},
): ExclusiveWorktreeDeletePreview {
  return {
    workspaceId: "ws-1",
    worktreePath: "/worktrees/a1b2c3d4/pamu",
    branch: "pamu/a1b2c3d4",
    existsOnDisk: true,
    dirty: {
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      totalCount: 0,
      isDirty: false,
    },
    locked: false,
    lockReason: null,
    hasSubmodules: false,
    blockers: [],
    defaultRemoveChecked: true,
    terminalCount: 0,
    ...overrides,
  };
}

// Renders ThreadDeleteDialogBody in the requested locale for markup assertions.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));
}

beforeEach(() => {
  appToast.dismissAll();
});

afterEach(() => {
  resetAppStateForTests();
  useWorkspaceFilePreviewStore.setState({ byRoot: {} });
});

describe("exclusive worktree coupled thread deletion state & options", () => {
  test("derives defaultChecked, disabled, requiresForce, and DeleteThreadOptions across clean, dirty, blocked, and non-exclusive cases", () => {
    // Non-exclusive thread omits options.
    expect(deriveExclusiveWorktreeDeleteState(null).present).toBe(false);
    expect(buildDeleteThreadOptions(null, true)).toBeUndefined();

    // Clean exclusive worktree defaults checked without force.
    const clean = makeExclusiveWorktree();
    const cleanState = deriveExclusiveWorktreeDeleteState(clean);
    expect(cleanState).toMatchObject({
      present: true,
      disabled: false,
      defaultChecked: true,
      requiresForce: false,
      isDirty: false,
      hasBlockers: false,
    });
    expect(buildDeleteThreadOptions(clean, true)).toEqual({
      removeWorktree: true,
      forceRemoveWorktree: false,
    });
    expect(buildDeleteThreadOptions(clean, false)).toEqual({
      removeWorktree: false,
      forceRemoveWorktree: false,
    });

    // Dirty exclusive worktree defaults unchecked and requires force when user opts in.
    const dirty = makeExclusiveWorktree({
      defaultRemoveChecked: false,
      dirty: {
        stagedCount: 1,
        unstagedCount: 2,
        untrackedCount: 1,
        totalCount: 4,
        isDirty: true,
      },
    });
    const dirtyState = deriveExclusiveWorktreeDeleteState(dirty);
    expect(dirtyState).toMatchObject({
      present: true,
      disabled: false,
      defaultChecked: false,
      requiresForce: true,
      isDirty: true,
      hasBlockers: false,
    });
    expect(buildDeleteThreadOptions(dirty, true)).toEqual({
      removeWorktree: true,
      forceRemoveWorktree: true,
    });

    // Blocked exclusive worktree disables checkbox and forces removeWorktree=false.
    const blocked = makeExclusiveWorktree({
      defaultRemoveChecked: false,
      blockers: [{ kind: "active_turn", count: 1, labels: ["Refactor"] }],
    });
    const blockedState = deriveExclusiveWorktreeDeleteState(blocked);
    expect(blockedState).toMatchObject({
      present: true,
      disabled: true,
      defaultChecked: false,
      hasBlockers: true,
    });
    expect(buildDeleteThreadOptions(blocked, true)).toEqual({
      removeWorktree: false,
      forceRemoveWorktree: false,
    });
  });

  test("ThreadDeleteDialogBody renders clean, dirty warning, blocked disabled state, and omits section for non-exclusive threads", async () => {
    const thread = makeWorktreeThread();

    // Non-exclusive thread: no coupled worktree section.
    const nonExclusiveHtml = await renderInLocale(
      "zh-CN",
      createElement(ThreadDeleteDialogBody, {
        thread,
        preview: makePreview(null),
        loadingPreview: false,
        previewError: null,
        deleting: false,
        removeWorktreeChecked: false,
        onRemoveWorktreeChange: () => {},
      }),
    );
    expect(nonExclusiveHtml).not.toContain(
      'data-testid="delete-thread-worktree-section"',
    );
    expect(nonExclusiveHtml).not.toContain('data-slot="status-alert"');
    expect(nonExclusiveHtml).not.toContain('data-slot="status-badge"');
    expect(nonExclusiveHtml).toContain("Claude Code · 3 条回复");

    // Untitled chat with live work shows inline warning without duplicating provider name in title.
    const liveUntitledHtml = await renderInLocale(
      "zh-CN",
      createElement(ThreadDeleteDialogBody, {
        thread: makeWorktreeThread({ title: null }),
        preview: {
          ...makePreview(null),
          threadTitle: null,
          localTurnCount: 0,
          hasActiveTurn: true,
          pendingInteractionCount: 1,
        },
        loadingPreview: false,
        previewError: null,
        deleting: false,
        removeWorktreeChecked: false,
        onRemoveWorktreeChange: () => {},
      }),
    );
    expect(liveUntitledHtml).toContain("新对话");
    expect(liveUntitledHtml).not.toContain("新对话 · Claude Code");
    expect(liveUntitledHtml).toContain("Claude Code · 暂无回复");
    expect(liveUntitledHtml).toContain(
      'data-testid="delete-thread-live-work-warning"',
    );

    // Dirty exclusive worktree checked: shows warning surface + force-discard warning.
    const dirtyHtml = await renderInLocale(
      "zh-CN",
      createElement(ThreadDeleteDialogBody, {
        thread,
        preview: makePreview(
          makeExclusiveWorktree({
            defaultRemoveChecked: false,
            dirty: {
              stagedCount: 1,
              unstagedCount: 2,
              untrackedCount: 0,
              totalCount: 3,
              isDirty: true,
            },
          }),
        ),
        loadingPreview: false,
        previewError: null,
        deleting: false,
        removeWorktreeChecked: true,
        onRemoveWorktreeChange: () => {},
      }),
    );
    expect(dirtyHtml).toContain('data-testid="delete-thread-worktree-section"');
    expect(dirtyHtml).toContain(
      'data-testid="delete-thread-worktree-checkbox"',
    );
    expect(dirtyHtml).toContain("pamu/a1b2c3d4");
    expect(dirtyHtml).toContain(
      'data-testid="delete-thread-worktree-force-warning"',
    );

    // Blocked exclusive worktree: disabled checkbox + blocker reasons in en-US.
    const blockedHtml = await renderInLocale(
      "en-US",
      createElement(ThreadDeleteDialogBody, {
        thread,
        preview: makePreview(
          makeExclusiveWorktree({
            defaultRemoveChecked: false,
            blockers: [
              { kind: "active_turn", count: 2, labels: ["Refactor", "Test"] },
            ],
          }),
        ),
        loadingPreview: false,
        previewError: null,
        deleting: false,
        removeWorktreeChecked: false,
        onRemoveWorktreeChange: () => {},
      }),
    );
    expect(blockedHtml).toContain(
      'data-testid="delete-thread-worktree-blockers"',
    );
    expect(blockedHtml).toContain("2 active task(s)");
    expect(blockedHtml).not.toContain("unsaved editor file(s)");
    expect(blockedHtml).toContain("disabled");

    // Open bound terminals do NOT block deletion and render the auto-close count notice.
    const withTerminalsHtml = await renderInLocale(
      "en-US",
      createElement(ThreadDeleteDialogBody, {
        thread,
        preview: makePreview(
          makeExclusiveWorktree({
            terminalCount: 2,
          }),
        ),
        loadingPreview: false,
        previewError: null,
        deleting: false,
        removeWorktreeChecked: true,
        onRemoveWorktreeChange: () => {},
      }),
    );
    expect(withTerminalsHtml).toContain(
      'data-testid="delete-thread-worktree-auto-close-terminals"',
    );
    expect(withTerminalsHtml).toContain("2 bound terminals");
    expect(withTerminalsHtml).not.toContain(
      'data-testid="delete-thread-worktree-blockers"',
    );
  });

  test("ThreadDeleteDialog and BatchThreadDeleteDialog allow record-only deletion with clear notice when preview fails", async () => {
    const thread = makeWorktreeThread();

    // Confirm button stays enabled when preview failed (only blocked while loading or deleting).
    expect(
      isThreadDeleteConfirmDisabled({
        deleting: false,
        loadingPreview: false,
      }),
    ).toBe(false);
    expect(
      isThreadDeleteConfirmDisabled({
        deleting: false,
        loadingPreview: true,
      }),
    ).toBe(true);
    expect(
      resolveThreadDeleteConfirmOptions({
        previewError: "Git worktree metadata corrupted",
        exclusiveWorktree: makeExclusiveWorktree(),
        removeWorktreeChecked: true,
      }),
    ).toEqual({ removeWorktree: false, forceRemoveWorktree: false });

    const singleFallbackHtml = await renderInLocale(
      "en-US",
      createElement(ThreadDeleteDialogBody, {
        thread,
        preview: null,
        loadingPreview: false,
        previewError: "Git status timed out",
        deleting: false,
        removeWorktreeChecked: false,
        onRemoveWorktreeChange: () => {},
        onRetryPreview: () => {},
      }),
    );
    expect(singleFallbackHtml).toContain("Git status timed out");
    expect(singleFallbackHtml).toContain(
      'data-testid="delete-thread-preview-fallback-note"',
    );
    expect(singleFallbackHtml).toContain(
      "unknown folders on disk will not be removed automatically",
    );
    expect(singleFallbackHtml).not.toContain(
      'data-testid="delete-thread-worktree-section"',
    );

    expect(
      isBatchThreadDeleteConfirmDisabled({
        deleting: false,
        loadingPreview: false,
        sessionCount: 3,
      }),
    ).toBe(false);
    expect(
      isBatchThreadDeleteConfirmDisabled({
        deleting: false,
        loadingPreview: false,
        sessionCount: 0,
      }),
    ).toBe(true);

    const batchFallbackHtml = await renderInLocale(
      "zh-CN",
      createElement(BatchThreadDeleteDialogBody, {
        target: { title: "Workspace A", threadIds: ["t-1", "t-2"] },
        preview: null,
        loadingPreview: false,
        previewError: "读取失败",
        sessionCount: 2,
        onRetryPreview: () => {},
      }),
    );
    expect(batchFallbackHtml).toContain("读取失败");
    expect(batchFallbackHtml).toContain(
      'data-testid="batch-delete-preview-fallback-note"',
    );
    expect(batchFallbackHtml).toContain("不会自动删除未知的磁盘目录");
  });

  test("deleteWorkspaceThread forwards DeleteThreadOptions and closes previews for the removed worktree root", async () => {
    const thread = makeWorktreeThread();
    const receivedCalls: Array<{
      threadId: string;
      options?: DeleteThreadOptions;
    }> = [];
    const rootKey = buildExecutionRootKey("ws-1", thread.worktreePath);

    useWorkspaceFilePreviewStore.setState({
      byRoot: {
        [rootKey]: {
          target: createExecutionRootTarget({
            workspaceId: "ws-1",
            worktreePath: thread.worktreePath,
            workspacePath: "/repo/pamu",
          }),
          tabs: [],
          activeTabPath: null,
        },
      },
    });

    installTestTransports({
      agent: {
        deleteThread: async (threadId, options) => {
          receivedCalls.push({ threadId, options });
          return {
            threadId,
            stoppedActiveTurn: false,
            closedPendingInteractions: 0,
            reclaimedPages: 0,
            worktreeRemoval: {
              status: "removed",
              worktreePath: thread.worktreePath ?? "",
              branchPreserved: "pamu/a1b2c3d4",
              deletedBranch: null,
              branchRetentionReason: null,
              failureCode: null,
              errorMessage: null,
              blockers: [],
              dirty: null,
              locked: false,
              lockReason: null,
              hasSubmodules: false,
            },
          };
        },
      },
    });

    const queryClient = new QueryClient();
    const toast = createToastCapture();
    try {
      const result = await deleteWorkspaceThread(thread, {
        queryClient,
        options: { removeWorktree: true, forceRemoveWorktree: false },
      });

      expect(result?.worktreeRemoval?.status).toBe("removed");
      expect(receivedCalls).toEqual([
        {
          threadId: thread.id,
          options: { removeWorktree: true, forceRemoveWorktree: false },
        },
      ]);
      expect(
        useWorkspaceFilePreviewStore.getState().byRoot[rootKey],
      ).toBeUndefined();
      expect(toast.latestError()).toBeNull();
    } finally {
      toast.dispose();
    }
  });

  test("deleteWorkspaceThread preserves preview tabs and emits localized error toast when worktree removal is blocked, requires_force, or failed", async () => {
    const thread = makeWorktreeThread();
    const rootKey = buildExecutionRootKey("ws-1", thread.worktreePath);

    const cases: Array<{
      removal: RemoveManagedWorktreeResult;
      expectedSnippet: string;
    }> = [
      {
        removal: {
          status: "blocked",
          worktreePath: thread.worktreePath ?? "",
          branchPreserved: "pamu/a1b2c3d4",
          deletedBranch: null,
          branchRetentionReason: null,
          failureCode: "worktree_busy",
          errorMessage: null,
          blockers: [{ kind: "active_turn", count: 1, labels: ["Refactor"] }],
          dirty: null,
          locked: false,
          lockReason: null,
          hasSubmodules: false,
        },
        expectedSnippet: "Manage worktrees",
      },
      {
        removal: {
          status: "requires_force",
          worktreePath: thread.worktreePath ?? "",
          branchPreserved: "pamu/a1b2c3d4",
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
        },
        expectedSnippet: "uncommitted changes",
      },
      {
        removal: {
          status: "failed",
          worktreePath: thread.worktreePath ?? "",
          branchPreserved: null,
          deletedBranch: null,
          branchRetentionReason: null,
          failureCode: "worktree_removal_failed",
          errorMessage: "移除受管 Worktree 失败，请关闭占用后重试",
          blockers: [],
          dirty: null,
          locked: false,
          lockReason: null,
          hasSubmodules: false,
        },
        expectedSnippet: "Failed to remove the worktree copy",
      },
    ];

    await i18n.changeLanguage("en-US");

    for (const testCase of cases) {
      appToast.dismissAll();
      useWorkspaceFilePreviewStore.setState({
        byRoot: {
          [rootKey]: {
            target: createExecutionRootTarget({
              workspaceId: "ws-1",
              worktreePath: thread.worktreePath,
              workspacePath: "/repo/pamu",
            }),
            tabs: [],
            activeTabPath: null,
          },
        },
      });

      installTestTransports({
        agent: {
          deleteThread: async (threadId) => ({
            threadId,
            stoppedActiveTurn: false,
            closedPendingInteractions: 0,
            reclaimedPages: 0,
            worktreeRemoval: testCase.removal,
          }),
        },
      });

      const toast = createToastCapture();
      try {
        const queryClient = new QueryClient();
        const result = await deleteWorkspaceThread(thread, {
          queryClient,
          options: { removeWorktree: true, forceRemoveWorktree: false },
        });

        expect(result?.worktreeRemoval?.status).toBe(testCase.removal.status);
        expect(
          useWorkspaceFilePreviewStore.getState().byRoot[rootKey],
        ).toBeDefined();
        const latestError = toast.latestError();
        expect(latestError).toBeTruthy();
        expect(latestError ?? "").toContain(testCase.expectedSnippet);
      } finally {
        toast.dispose();
      }
    }
  });
});
