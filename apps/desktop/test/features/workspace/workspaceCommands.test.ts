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
  removeEmptyWorkspace,
  restoreWorkspaceThread,
  THREADS_QUERY_KEY,
  useWorkspaceCommandStore,
  WORKSPACES_QUERY_KEY,
} from "@/features/workspace/workspaceCommands";
import { useWorkspaceTrustStore } from "@/features/workspace/workspaceTrustStore";
import { useDraftStore, useNavigationStore, useSettingsStore } from "@/state";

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
          return makeThread({
            id: "thread-new",
            workspaceId: "ws-1",
            permissionMode: input.permissionMode ?? "ask",
            modelId: input.modelId ?? null,
          });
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

    installTestTransports({
      shell: {
        pickWorkspaceDirectory: async () => "/repo/c",
      },
      agent: {
        registerWorkspace: async (path) =>
          makeWorkspace({ id: "ws-3", path, name: "repo-c" }),
        removeWorkspace: async () => {},
      },
    });

    const openPromise = openWorkspaceWithPicker({ queryClient });
    await Promise.resolve();
    useWorkspaceTrustStore.getState().respond(true);
    const opened = await openPromise;
    expect(opened?.id).toBe("ws-3");
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-3");

    const removed = await removeEmptyWorkspace("ws-3", { queryClient });
    expect(removed).toBe(true);
    expect(useNavigationStore.getState().activeWorkspaceId).toBeNull();
  });
});
