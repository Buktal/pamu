/**
 * Headless unit tests for `workspaceCommands.ts`, verifying workspace/thread lifecycle commands,
 * shared command busy tracking, unified ephemeral cleanup, fallback thread selection, and query invalidation without mounting React components.
 */

import { afterEach, describe, expect, test } from "bun:test";
import "@/i18n";
import type { Thread, Workspace } from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import {
  resetAppStateForTests,
  startShellLifecycleForTests,
} from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import { installTestTransports } from "#test/support/transportHarness";
import { threadSubmitRegistry } from "@/features/threads";
import { useWorkspaceFilePreviewStore } from "@/features/workspace/file-preview/filePreviewStore";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  archiveWorkspaceThread,
  createWorkspaceThread,
  deleteArchivedWorkspaceThreads,
  deleteWorkspaceThread,
  openWorkspaceWithPicker,
  reconcileActiveWorkspaceSelection,
  relocateWorkspaceWithPicker,
  removeWorkspaceFromList,
  renameWorkspaceThread,
  reorderWorkspaceList,
  restoreWorkspaceThread,
  THREADS_QUERY_KEY,
  threadCommandScope,
  useWorkspaceCommandStore,
  WORKSPACES_QUERY_KEY,
  workspaceCommandScope,
} from "@/features/workspace/workspaceCommands";
import {
  SCHEDULED_TASKS_QUERY_KEY,
  useDraftStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";

// Creates a minimal Workspace fixture for headless command tests.
function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-1",
    path: "/repo/a",
    name: "repo-a",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1_000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
    ...overrides,
  };
}

// Creates a minimal Thread fixture for headless command tests.
function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    workspaceId: "ws-1",
    workspace: "/repo/a",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    title: "Thread 1",
    isTitleLocked: false,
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
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

afterEach(() => {
  resetAppStateForTests();
  useWorkspaceCommandStore.setState(
    useWorkspaceCommandStore.getInitialState(),
    true,
  );
  useWorkspaceFilePreviewStore.getState().closeWorkspaceTabs("ws-1");
  useWorkspaceFilePreviewStore.getState().closeWorkspaceTabs("ws-3");
});

describe("workspaceCommands", () => {
  test("creates a thread using provider instance defaults, selects it, tracks busy state, and invalidates queries", async () => {
    const queryClient = new QueryClient();
    const invalidated: string[][] = [];
    const origInvalidate = queryClient.invalidateQueries.bind(queryClient);
    queryClient.invalidateQueries = (async (filters) => {
      if (filters?.queryKey) {
        invalidated.push(filters.queryKey as string[]);
      }
      return origInvalidate(filters);
    }) as QueryClient["invalidateQueries"];

    useSettingsStore.setState((state) => ({
      settings: {
        ...state.settings,
        providerInstances: {
          ...state.settings.providerInstances,
          claude: {
            ...state.settings.providerInstances.claude,
            lastPermissionMode: "auto_edit",
            lastModelId: "claude-sonnet-4-6",
            lastReasoningEffort: "medium",
          },
        },
      },
    }));

    let busyDuringCreate = false;
    let receivedPermissionMode: string | null | undefined;
    let receivedModelId: string | null | undefined;
    let capturedModes: Array<string | null | undefined> = [];
    installTestTransports({
      agent: {
        createThread: async (input) => {
          busyDuringCreate =
            useWorkspaceCommandStore.getState().pendingCount > 0;
          receivedPermissionMode = input.permissionMode;
          capturedModes.push(input.permissionMode);
          receivedModelId = input.modelId;
          return {
            thread: makeThread({
              id: "thread-new",
              workspaceId: "ws-1",
              permissionMode: input.permissionMode ?? "ask",
              modelId: input.modelId ?? null,
            }),
            worktreeBootstrap: null,
          };
        },
      },
    });

    const created = await createWorkspaceThread(
      {
        workspace: makeWorkspace(),
        instanceId: "claude",
        initialDraft: "Bootstrap prompt",
      },
      { queryClient },
    );

    expect(created?.id).toBe("thread-new");
    expect(busyDuringCreate).toBe(true);
    expect(useWorkspaceCommandStore.getState().pendingCount).toBe(0);
    expect(receivedPermissionMode).toBe("auto_edit");
    expect(receivedModelId).toBe("claude-sonnet-4-6");
    expect(useNavigationStore.getState().activeThreadId).toBe("thread-new");
    expect(useDraftStore.getState().threadDrafts["thread-new"]).toBe(
      "Bootstrap prompt",
    );
    expect(invalidated).toContainEqual([...WORKSPACES_QUERY_KEY]);
    expect(invalidated).toContainEqual([...THREADS_QUERY_KEY]);

    // When a provider instance has no saved lastPermissionMode, new threads default to "ask".
    useSettingsStore.setState((state) => ({
      settings: {
        ...state.settings,
        providerInstances: {
          ...state.settings.providerInstances,
          claude: {
            ...state.settings.providerInstances.claude,
            lastPermissionMode: null,
          },
        },
      },
    }));
    capturedModes = [];
    await createWorkspaceThread(
      { workspace: makeWorkspace(), instanceId: "claude" },
      { queryClient },
    );
    expect(capturedModes).toEqual(["ask"]);
  });

  test("archives and deletes active threads by purging ephemeral state and selecting the next fallback thread", async () => {
    startShellLifecycleForTests();
    const queryClient = new QueryClient();
    const t1 = makeThread({ id: "t-1", updatedAt: 2_000 });
    const t2 = makeThread({ id: "t-2", updatedAt: 1_000 });
    queryClient.setQueryData(THREADS_QUERY_KEY, [t1, t2]);
    useNavigationStore.getState().selectThread("t-1", "ws-1");
    useDraftStore.getState().setThreadDraft("t-1", "unsent draft");
    threadSubmitRegistry.seedPending("t-1", "unsent draft", "turn-seed-1");

    installTestTransports({
      agent: {
        archiveThread: async () => ({ ...t1, archivedAt: 3_000 }),
        deleteThread: async () => ({
          threadId: "t-2",
          stoppedActiveTurn: false,
          closedPendingInteractions: 0,
          reclaimedPages: 1,
          worktreeRemoval: null,
        }),
      },
    });

    const archived = await archiveWorkspaceThread(t1, { queryClient });
    expect(archived?.archivedAt).toBe(3_000);
    expect(useDraftStore.getState().threadDrafts["t-1"]).toBeUndefined();
    expect(useNavigationStore.getState().activeThreadId).toBe("t-2");

    // Delete the remaining active thread -> falls back to new task in the same workspace.
    queryClient.setQueryData(THREADS_QUERY_KEY, [t2]);
    const deleted = await deleteWorkspaceThread(t2, { queryClient });
    expect(deleted?.threadId).toBe("t-2");
    expect(useNavigationStore.getState().activeThreadId).toBeNull();
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-1");
    expect(useNavigationStore.getState().activeView).toBe("home");
  });

  test("batch deletes archived threads and resets active view when the open archived thread is deleted", async () => {
    const queryClient = new QueryClient();
    useNavigationStore.getState().selectThread("arch-1", "ws-1");
    useDraftStore.getState().setThreadDraft("arch-1", "stale");

    installTestTransports({
      agent: {
        deleteArchivedThreads: async (ids) => ({
          deletedThreadIds: ids,
          skippedThreadIds: [],
          reclaimedPages: 4,
        }),
      },
    });

    const result = await deleteArchivedWorkspaceThreads(["arch-1", "arch-2"], {
      queryClient,
    });
    expect(result?.deletedThreadIds).toEqual(["arch-1", "arch-2"]);
    expect(useDraftStore.getState().threadDrafts["arch-1"]).toBeUndefined();
    expect(useNavigationStore.getState().activeThreadId).toBeNull();
    expect(useNavigationStore.getState().activeView).toBe("home");
  });

  test("reports command failures through appToast without leaking uncaught exceptions", async () => {
    const queryClient = new QueryClient();
    installTestTransports({
      agent: {
        restoreThread: async () => {
          throw new Error("DB locked [PMU-9999]");
        },
      },
    });

    const toast = createToastCapture();
    try {
      const restored = await restoreWorkspaceThread("t-fail", { queryClient });
      expect(restored).toBeNull();
      expect(useWorkspaceCommandStore.getState().pendingCount).toBe(0);
      expect(toast.latestError()).toContain("PMU-9999");
    } finally {
      toast.dispose();
    }
  });

  test("opens, removes, and reconciles workspaces cleanly", async () => {
    const queryClient = new QueryClient();
    const ws1 = makeWorkspace({ id: "ws-1", available: false });
    const ws2 = makeWorkspace({
      id: "ws-2",
      path: "/repo/b",
      name: "repo-b",
      available: true,
    });
    queryClient.setQueryData(ARCHIVED_THREADS_QUERY_KEY, []);

    reconcileActiveWorkspaceSelection([ws1, ws2]);
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-2");

    const registeredPaths: string[] = [];
    installTestTransports({
      shell: {
        pickWorkspaceDirectory: async () => "/repo/c",
      },
      agent: {
        registerWorkspace: async (path) => {
          registeredPaths.push(path);
          return makeWorkspace({ id: "ws-3", path, name: "repo-c" });
        },
        removeWorkspace: async () => {},
      },
    });

    const opened = await openWorkspaceWithPicker({ queryClient });
    expect(opened?.id).toBe("ws-3");
    expect(registeredPaths).toEqual(["/repo/c"]);
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-3");

    const removed = await removeWorkspaceFromList("ws-3", { queryClient });
    expect(removed).toBe(true);
    expect(useNavigationStore.getState().activeWorkspaceId).toBeNull();
  });

  test("openWorkspaceWithPicker skips registration when folder picker is cancelled", async () => {
    const queryClient = new QueryClient();
    let registerCalls = 0;
    installTestTransports({
      shell: {
        pickWorkspaceDirectory: async () => null,
      },
      agent: {
        registerWorkspace: async (path) => {
          registerCalls += 1;
          return makeWorkspace({ id: "ws-cancelled", path });
        },
      },
    });

    const opened = await openWorkspaceWithPicker({ queryClient });
    expect(opened).toBeNull();
    expect(registerCalls).toBe(0);
  });

  test("removeWorkspaceFromList evicts owned active and archived threads, drafts, and invalidates scheduled tasks", async () => {
    const queryClient = new QueryClient();
    const ownedActive = makeThread({ id: "t-act", workspaceId: "ws-drop" });
    const ownedArchived = makeThread({
      id: "t-arch",
      workspaceId: "ws-drop",
      archivedAt: 1_500,
    });
    const siblingActive = makeThread({ id: "t-keep", workspaceId: "ws-keep" });
    queryClient.setQueryData(THREADS_QUERY_KEY, [ownedActive, siblingActive]);
    queryClient.setQueryData(ARCHIVED_THREADS_QUERY_KEY, [ownedArchived]);
    queryClient.setQueryData(SCHEDULED_TASKS_QUERY_KEY, []);

    const invalidated: string[] = [];
    const origInvalidate = queryClient.invalidateQueries.bind(queryClient);
    queryClient.invalidateQueries = async (filters, options) => {
      if (Array.isArray(filters?.queryKey) && filters.queryKey[0]) {
        invalidated.push(String(filters.queryKey[0]));
      }
      return origInvalidate(filters, options);
    };

    useDraftStore.getState().setThreadDraft("t-act", "unsent draft");
    useDraftStore.getState().setThreadDraft("t-keep", "keep draft");
    useNavigationStore.getState().selectThread("t-act", "ws-drop");

    installTestTransports({
      agent: {
        removeWorkspace: async () => {},
      },
    });

    const removed = await removeWorkspaceFromList("ws-drop", { queryClient });
    expect(removed).toBe(true);
    expect(useDraftStore.getState().threadDrafts["t-act"]).toBeUndefined();
    expect(useDraftStore.getState().threadDrafts["t-keep"]).toBe("keep draft");
    expect(useNavigationStore.getState().activeWorkspaceId).toBeNull();
    expect(useNavigationStore.getState().activeThreadId).toBeNull();
    expect(invalidated).toContain("workspaces");
    expect(invalidated).toContain("threads");
    expect(invalidated).toContain("archived-threads");
    expect(invalidated).toContain("scheduled-tasks");
  });

  test("removeWorkspaceFromList also purges cached side-chat projections belonging to the workspace", async () => {
    const queryClient = new QueryClient();
    const { threadProjectionStore } = await import("@/agent/projection");
    const parent = makeThread({ id: "t-parent", workspaceId: "ws-side" });
    const sideChat = makeThread({
      id: "t-side",
      workspaceId: "ws-side",
      sideChatParentThreadId: "t-parent",
    });
    queryClient.setQueryData(THREADS_QUERY_KEY, [parent]);
    queryClient.setQueryData(ARCHIVED_THREADS_QUERY_KEY, []);

    threadProjectionStore.setState((state) => ({
      projections: {
        ...state.projections,
        "t-side": {
          threadId: "t-side",
          snapshot: {
            seq: 1,
            thread: sideChat,
            turns: [],
            requests: [],
            plan: null,
            capabilities: null,
            notices: [],
            olderCursor: null,
            hasMoreHistory: false,
            totalTurnCount: 0,
            compactionStarting: false,
            queuedFollowups: [],
            followupPauseReason: null,
            pendingImmediateFollowupId: null,
          },
          status: "idle",
          error: null,
          gapRecoveries: 0,
          itemDetails: {},
          itemDetailOrder: [],
          hasNewerHistory: false,
          newerCursor: null,
          loadingOlder: false,
          loadingNewer: false,
          historyError: null,
          anchoredTurnId: null,
          anchorNonce: 0,
        },
      },
      projectionOrder: [...state.projectionOrder, "t-side"],
    }));
    useDraftStore.getState().setThreadDraft("t-side", "side draft");

    installTestTransports({
      agent: {
        removeWorkspace: async () => {},
      },
    });

    const removed = await removeWorkspaceFromList("ws-side", { queryClient });
    expect(removed).toBe(true);
    expect(useDraftStore.getState().threadDrafts["t-side"]).toBeUndefined();
    expect(
      threadProjectionStore.getState().projections["t-side"],
    ).toBeUndefined();
  });

  test("WorkspaceRemoveDialogBody renders counts and Layer B copy and confirm helper keeps dialog open on failure", async () => {
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { I18nextProvider } = await import("react-i18next");
    const { default: i18n } = await import("@/i18n");
    const { WorkspaceRemoveDialogBody, executeWorkspaceRemoveConfirm } =
      await import("@/features/workspace/WorkspaceRemoveDialog");

    const ws = makeWorkspace({ id: "ws-rm", name: "demo-repo" });
    const preview = {
      workspaceId: "ws-rm",
      activeThreadCount: 3,
      archivedThreadCount: 2,
      scheduledTaskCount: 1,
    };

    const prevLng = i18n.language;
    try {
      await i18n.changeLanguage("zh-CN");
      const zhDesc = i18n.t("workspaceRemove.description");
      expect(zhDesc).toContain("不会删除本地文件");
      expect(zhDesc).not.toContain("受管 Worktree");
      expect(zhDesc).not.toContain("本地记录");
      const zhHtml = renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(WorkspaceRemoveDialogBody, { preview }),
        ),
      );
      expect(zhHtml).toContain('data-testid="workspace-remove-active-count"');
      expect(zhHtml).toContain(">3<");
      expect(zhHtml).toContain(">2<");
      expect(zhHtml).toContain(">1<");

      await i18n.changeLanguage("en-US");
      const enDesc = i18n.t("workspaceRemove.description");
      expect(enDesc).toContain("Local files will not be deleted.");
      expect(enDesc).not.toContain("managed Worktree");
      expect(enDesc).not.toContain("local records");
    } finally {
      await i18n.changeLanguage(prevLng);
    }

    let closedCount = 0;
    const failedResult = await executeWorkspaceRemoveConfirm(
      ws,
      async () => false,
      () => {
        closedCount += 1;
      },
    );
    expect(failedResult).toBe(false);
    expect(closedCount).toBe(0);

    const okResult = await executeWorkspaceRemoveConfirm(
      ws,
      async () => true,
      () => {
        closedCount += 1;
      },
    );
    expect(okResult).toBe(true);
    expect(closedCount).toBe(1);
  });

  test("requestRemoveWorkspace removes empty workspaces immediately and stages confirmation when non-empty", async () => {
    const { requestRemoveWorkspace } = await import(
      "@/features/shell/sidebar/useSidebarController"
    );
    const emptyWs = makeWorkspace({ id: "ws-empty", name: "empty" });
    const fullWs = makeWorkspace({ id: "ws-full", name: "full" });
    const removedIds: string[] = [];
    const staged: Array<{ workspaceId: string; active: number }> = [];

    installTestTransports({
      agent: {
        previewWorkspaceRemove: async (workspaceId) =>
          workspaceId === "ws-empty"
            ? {
                workspaceId,
                activeThreadCount: 0,
                archivedThreadCount: 0,
                scheduledTaskCount: 0,
              }
            : {
                workspaceId,
                activeThreadCount: 2,
                archivedThreadCount: 1,
                scheduledTaskCount: 0,
              },
        removeWorkspace: async (workspaceId) => {
          removedIds.push(workspaceId);
        },
      },
    });

    await requestRemoveWorkspace(emptyWs, (target) => {
      staged.push({
        workspaceId: target.workspace.id,
        active: target.preview.activeThreadCount,
      });
    });
    expect(removedIds).toEqual(["ws-empty"]);
    expect(staged).toEqual([]);

    await requestRemoveWorkspace(fullWs, (target) => {
      staged.push({
        workspaceId: target.workspace.id,
        active: target.preview.activeThreadCount,
      });
    });
    expect(removedIds).toEqual(["ws-empty"]);
    expect(staged).toEqual([{ workspaceId: "ws-full", active: 2 }]);
  });

  test("reorderWorkspaceList applies optimistic order, persists via IPC, and rolls back with toast on failure", async () => {
    const queryClient = new QueryClient();
    const wsA = makeWorkspace({ id: "ws-a", name: "Alpha" });
    const wsB = makeWorkspace({ id: "ws-b", name: "Beta" });
    const wsC = makeWorkspace({ id: "ws-c", name: "Gamma" });
    queryClient.setQueryData(WORKSPACES_QUERY_KEY, [wsA, wsB, wsC]);

    let observedOptimisticIds: string[] | undefined;
    installTestTransports({
      agent: {
        reorderWorkspaces: async (workspaceIds) => {
          observedOptimisticIds = queryClient
            .getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY)
            ?.map((ws) => ws.id);
          expect(workspaceIds).toEqual(["ws-c", "ws-a", "ws-b"]);
          return [wsC, wsA, wsB];
        },
      },
    });

    const result = await reorderWorkspaceList(["ws-c", "ws-a", "ws-b"], {
      queryClient,
    });
    expect(observedOptimisticIds).toEqual(["ws-c", "ws-a", "ws-b"]);
    expect(result?.map((ws) => ws.id)).toEqual(["ws-c", "ws-a", "ws-b"]);
    expect(
      queryClient
        .getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY)
        ?.map((ws) => ws.id),
    ).toEqual(["ws-c", "ws-a", "ws-b"]);

    const toastCapture = createToastCapture();
    installTestTransports({
      agent: {
        reorderWorkspaces: async () => {
          throw {
            code: "database_error",
            errorId: "err-reorder-1",
            detail: "disk busy",
          };
        },
      },
    });

    try {
      const failed = await reorderWorkspaceList(["ws-b", "ws-c", "ws-a"], {
        queryClient,
      });
      expect(failed).toBeNull();
      expect(
        queryClient
          .getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY)
          ?.map((ws) => ws.id),
      ).toEqual(["ws-c", "ws-a", "ws-b"]);
      expect(toastCapture.latestError()).toContain("err-reorder-1");
    } finally {
      toastCapture.dispose();
    }
  });

  test("removeWorkspaceFromList purges cached archived thread projections even when ARCHIVED_THREADS_QUERY_KEY is empty", async () => {
    const queryClient = new QueryClient();
    const { threadProjectionStore } = await import("@/agent/projection");
    const archivedThread = makeThread({
      id: "t-arch-proj",
      workspaceId: "ws-proj-drop",
      archivedAt: 1_500,
    });
    queryClient.setQueryData(THREADS_QUERY_KEY, []);

    threadProjectionStore.setState((state) => ({
      projections: {
        ...state.projections,
        "t-arch-proj": {
          threadId: "t-arch-proj",
          snapshot: {
            seq: 1,
            thread: archivedThread,
            turns: [],
            requests: [],
            plan: null,
            capabilities: null,
            notices: [],
            olderCursor: null,
            hasMoreHistory: false,
            totalTurnCount: 0,
            compactionStarting: false,
            queuedFollowups: [],
            followupPauseReason: null,
            pendingImmediateFollowupId: null,
          },
          status: "idle",
          error: null,
          gapRecoveries: 0,
          itemDetails: {},
          itemDetailOrder: [],
          hasNewerHistory: false,
          newerCursor: null,
          loadingOlder: false,
          loadingNewer: false,
          historyError: null,
          anchoredTurnId: null,
          anchorNonce: 0,
        },
      },
      projectionOrder: [...state.projectionOrder, "t-arch-proj"],
    }));
    useDraftStore.getState().setThreadDraft("t-arch-proj", "stale draft");

    installTestTransports({
      agent: {
        removeWorkspace: async () => {},
      },
    });

    const removed = await removeWorkspaceFromList("ws-proj-drop", {
      queryClient,
    });
    expect(removed).toBe(true);
    expect(
      threadProjectionStore.getState().projections["t-arch-proj"],
    ).toBeUndefined();
    expect(
      useDraftStore.getState().threadDrafts["t-arch-proj"],
    ).toBeUndefined();
  });

  test("scopes command busy state by entity so OS directory pickers and sibling workspace/thread actions never freeze unrelated Home composer", async () => {
    const queryClient = new QueryClient();
    const wsA = makeWorkspace({ id: "ws-a", path: "/repo/a", name: "a" });
    const wsB = makeWorkspace({ id: "ws-b", path: "/repo/b", name: "b" });
    const threadB = makeThread({ id: "t-b", workspaceId: "ws-b" });
    queryClient.setQueryData(WORKSPACES_QUERY_KEY, [wsA, wsB]);
    queryClient.setQueryData(THREADS_QUERY_KEY, [threadB]);

    let resolvePicker!: (path: string | null) => void;
    let resolveRelocate!: (ws: Workspace) => void;
    let resolveRemoveB!: () => void;
    let resolveRenameB!: (thread: Thread) => void;
    let resolveCreateA!: (result: {
      thread: Thread;
      worktreeBootstrap: null;
    }) => void;

    installTestTransports({
      shell: {
        pickWorkspaceDirectory: () =>
          new Promise<string | null>((resolve) => {
            resolvePicker = resolve;
          }),
      },
      agent: {
        registerWorkspace: async (path) =>
          makeWorkspace({ id: "ws-new", path, name: "new" }),
        relocateWorkspace: () =>
          new Promise<Workspace>((resolve) => {
            resolveRelocate = resolve;
          }),
        removeWorkspace: () =>
          new Promise<void>((resolve) => {
            resolveRemoveB = resolve;
          }),
        renameThread: () =>
          new Promise<Thread>((resolve) => {
            resolveRenameB = resolve;
          }),
        createThread: () =>
          new Promise((resolve) => {
            resolveCreateA = resolve;
          }),
      },
    });

    // 1. OS directory picker open via openWorkspaceWithPicker does not mark ws-a busy.
    const openPromise = openWorkspaceWithPicker({ queryClient });
    expect(useWorkspaceCommandStore.getState().isScopeBusy("picker")).toBe(
      true,
    );
    expect(
      useWorkspaceCommandStore
        .getState()
        .isScopeBusy(workspaceCommandScope("ws-a")),
    ).toBe(false);
    resolvePicker(null);
    await openPromise;
    expect(useWorkspaceCommandStore.getState().isScopeBusy("picker")).toBe(
      false,
    );

    // 2. Relocating ws-a: OS picker phase does not freeze ws-a; IPC relocate phase marks only ws-a busy.
    const relocatePromise = relocateWorkspaceWithPicker("ws-a", {
      queryClient,
    });
    expect(useWorkspaceCommandStore.getState().isScopeBusy("picker")).toBe(
      true,
    );
    expect(
      useWorkspaceCommandStore
        .getState()
        .isScopeBusy(workspaceCommandScope("ws-a")),
    ).toBe(false);
    resolvePicker("/repo/a-moved");
    await Promise.resolve();
    await Promise.resolve();
    expect(
      useWorkspaceCommandStore
        .getState()
        .isScopeBusy(workspaceCommandScope("ws-a")),
    ).toBe(true);
    expect(
      useWorkspaceCommandStore
        .getState()
        .isScopeBusy(workspaceCommandScope("ws-b")),
    ).toBe(false);
    resolveRelocate({ ...wsA, path: "/repo/a-moved" });
    await relocatePromise;
    expect(
      useWorkspaceCommandStore
        .getState()
        .isScopeBusy(workspaceCommandScope("ws-a")),
    ).toBe(false);

    // 3. Removing ws-b or renaming a thread never marks ws-a busy.
    const removeBPromise = removeWorkspaceFromList("ws-b", { queryClient });
    const renameBPromise = renameWorkspaceThread("t-b", "Renamed", {
      queryClient,
    });
    expect(
      useWorkspaceCommandStore
        .getState()
        .isScopeBusy(workspaceCommandScope("ws-b")),
    ).toBe(true);
    expect(
      useWorkspaceCommandStore
        .getState()
        .isScopeBusy(threadCommandScope("t-b")),
    ).toBe(true);
    expect(
      useWorkspaceCommandStore
        .getState()
        .isScopeBusy(workspaceCommandScope("ws-a")),
    ).toBe(false);
    resolveRemoveB();
    resolveRenameB({ ...threadB, title: "Renamed" });
    await Promise.all([removeBPromise, renameBPromise]);

    // 4. Creating a thread in ws-a marks only ws-a busy, not ws-b.
    const createPromise = createWorkspaceThread(
      { workspace: wsA, instanceId: "claude" },
      { queryClient },
    );
    expect(
      useWorkspaceCommandStore
        .getState()
        .isScopeBusy(workspaceCommandScope("ws-a")),
    ).toBe(true);
    expect(
      useWorkspaceCommandStore
        .getState()
        .isScopeBusy(workspaceCommandScope("ws-b")),
    ).toBe(false);
    resolveCreateA({
      thread: makeThread({ id: "t-new-a", workspaceId: "ws-a" }),
      worktreeBootstrap: null,
    });
    await createPromise;
    expect(useWorkspaceCommandStore.getState().pendingCount).toBe(0);
    expect(useWorkspaceCommandStore.getState().pendingByScope).toEqual({});
  });
});
