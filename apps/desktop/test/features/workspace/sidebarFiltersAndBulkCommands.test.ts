/**
 * Unit tests for sidebar thread tag normalization, status/tag filtering helpers,
 * and batch workspace commands (tag update, batch archive with Undo toast, batch delete).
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
import {
  bulkArchiveWorkspaceThreads,
  bulkDeleteWorkspaceThreads,
  updateWorkspaceThreadsTags,
} from "@/features/workspace/workspaceBulkCommands";
import {
  THREADS_QUERY_KEY,
  useWorkspaceCommandStore,
} from "@/features/workspace/workspaceCommands";
import {
  collectSidebarTags,
  groupThreadsByWorkspace,
  normalizeThreadTagInput,
} from "@/features/workspace/workspaceUtils";
import { useDraftStore, useNavigationStore } from "@/state";

const WS_MAIN: Workspace = {
  id: "ws-main",
  path: "/repo/pamu",
  name: "pamu",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 2000,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
  autoRunWorktreeSetup: false,
};

function makeThread(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    workspaceId: "ws-main",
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
    instanceDisplayName: "Claude Code",
    instanceAccentColor: "orange",
    instanceDeleted: false,
    title: overrides.id,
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
    tags: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

afterEach(() => {
  resetAppStateForTests();
  useWorkspaceCommandStore.setState(
    useWorkspaceCommandStore.getInitialState(),
    true,
  );
});

describe("sidebar tag and filter helpers", () => {
  test("normalizeThreadTagInput trims, strips leading hashes, collapses spaces, and enforces 32-char cap", () => {
    expect(normalizeThreadTagInput("  ##Bug   Fix  ")).toBe("Bug Fix");
    expect(normalizeThreadTagInput("   ###   ")).toBeNull();
    expect(normalizeThreadTagInput("a".repeat(32))).toBe("a".repeat(32));
    expect(normalizeThreadTagInput("a".repeat(33))).toBeNull();
  });

  test("collectSidebarTags deduplicates case-insensitively across active threads and sorts by frequency", () => {
    const threads = [
      makeThread({ id: "t-1", tags: ["bug", "release"] }),
      makeThread({ id: "t-2", tags: ["Bug", "frontend"] }),
      makeThread({
        id: "t-3",
        tags: ["release", "archived-only"],
        archivedAt: 5000,
      }),
    ];

    const summary = collectSidebarTags(threads);
    expect(summary).toEqual([
      { key: "bug", label: "bug", count: 2 },
      { key: "frontend", label: "frontend", count: 1 },
      { key: "release", label: "release", count: 1 },
    ]);
  });

  test("groupThreadsByWorkspace filters by running, waiting, unread, pinned, and tag filters", () => {
    const tRunning = makeThread({
      id: "t-running",
      title: "Migrate schema",
      tags: ["backend", "release"],
    });
    const tWaiting = makeThread({
      id: "t-waiting",
      title: "Approve migration",
      tags: ["backend"],
    });
    const tUnread = makeThread({
      id: "t-unread",
      title: "Check diff",
      tags: ["bug"],
    });
    const tPinned = makeThread({
      id: "t-pinned",
      title: "Release notes",
      pinnedAt: 9000,
      tags: ["Release"],
    });
    const all = [tRunning, tWaiting, tUnread, tPinned];

    const resolveLiveStatus = (id: string) => {
      if (id === "t-running") return "running" as const;
      if (id === "t-waiting") return "pending-approval" as const;
      if (id === "t-unread") return "unread-complete" as const;
      return "idle" as const;
    };

    const running = groupThreadsByWorkspace([WS_MAIN], all, "", {
      status: "running",
      resolveLiveStatus,
    });
    expect(running.groups[0]?.threads.map((t) => t.id)).toEqual(["t-running"]);

    const waiting = groupThreadsByWorkspace([WS_MAIN], all, "", {
      status: "waiting",
      resolveLiveStatus,
    });
    expect(waiting.groups[0]?.threads.map((t) => t.id)).toEqual(["t-waiting"]);

    const unread = groupThreadsByWorkspace([WS_MAIN], all, "", {
      status: "unread",
      resolveLiveStatus,
    });
    expect(unread.groups[0]?.threads.map((t) => t.id)).toEqual(["t-unread"]);

    const pinned = groupThreadsByWorkspace([WS_MAIN], all, "", {
      status: "pinned",
    });
    expect(pinned.groups[0]?.threads.map((t) => t.id)).toEqual(["t-pinned"]);

    const byTag = groupThreadsByWorkspace([WS_MAIN], all, "", {
      tag: "release",
    });
    expect(byTag.groups[0]?.threads.map((t) => t.id)).toEqual([
      "t-pinned",
      "t-running",
    ]);

    const combined = groupThreadsByWorkspace([WS_MAIN], all, "migrate", {
      status: "running",
      tag: "backend",
      resolveLiveStatus,
    });
    expect(combined.groups[0]?.threads.map((t) => t.id)).toEqual(["t-running"]);

    const empty = groupThreadsByWorkspace([WS_MAIN], all, "", {
      status: "pinned",
      tag: "bug",
    });
    expect(empty.groups).toHaveLength(0);
  });
});

describe("sidebar batch workspace commands", () => {
  test("updateWorkspaceThreadsTags calls IPC and updates the threads query cache", async () => {
    const queryClient = new QueryClient();
    const t1 = makeThread({ id: "t-1", tags: ["bug"] });
    const t2 = makeThread({ id: "t-2", tags: [] });
    queryClient.setQueryData(THREADS_QUERY_KEY, [t1, t2]);

    let receivedInput: unknown = null;
    installTestTransports({
      agent: {
        batchUpdateThreadTags: async (input) => {
          receivedInput = input;
          return {
            updatedThreads: [
              { ...t1, tags: ["bug", "release"] },
              { ...t2, tags: ["release"] },
            ],
            skippedThreadIds: [],
          };
        },
      },
    });

    const result = await updateWorkspaceThreadsTags(
      {
        threadIds: ["t-1", "t-2"],
        addTags: ["release"],
        removeTags: [],
      },
      { queryClient },
    );

    expect(receivedInput).toEqual({
      threadIds: ["t-1", "t-2"],
      addTags: ["release"],
      removeTags: [],
    });
    expect(result?.updatedThreads).toHaveLength(2);
    const cached = queryClient.getQueryData<Thread[]>(THREADS_QUERY_KEY);
    expect(cached?.map((t) => t.tags)).toEqual([
      ["bug", "release"],
      ["release"],
    ]);
  });

  test("bulkArchiveWorkspaceThreads archives idle threads, skips active ones, emits Undo toast, and restores on Undo", async () => {
    startShellLifecycleForTests();
    const queryClient = new QueryClient();
    const t1 = makeThread({ id: "t-1" });
    const t2 = makeThread({ id: "t-2" });
    queryClient.setQueryData(THREADS_QUERY_KEY, [t1, t2]);
    useNavigationStore.getState().selectThread("t-1", "ws-main");
    useDraftStore.getState().setThreadDraft("t-1", "draft to clear");

    const restoredIds: string[] = [];
    installTestTransports({
      agent: {
        archiveThreadsBatch: async () => ({
          archivedThreadIds: ["t-1"],
          skippedThreadIds: ["t-2"],
        }),
        restoreThread: async (id) => {
          restoredIds.push(id);
          return { ...t1, archivedAt: null };
        },
      },
    });

    const toastCapture = createToastCapture();
    try {
      const result = await bulkArchiveWorkspaceThreads(["t-1", "t-2"], {
        queryClient,
      });

      expect(result).toEqual({
        archivedThreadIds: ["t-1"],
        skippedThreadIds: ["t-2"],
      });
      expect(useDraftStore.getState().threadDrafts["t-1"]).toBeUndefined();
      expect(useNavigationStore.getState().activeThreadId).toBeNull();

      const successToast = toastCapture.toasts.find(
        (toast) => toast.data?.tone === "success",
      );
      expect(successToast).toBeDefined();
      expect(successToast?.data?.action?.onClick).toBeDefined();
      successToast?.data?.action?.onClick();
      await Promise.resolve();
      await Promise.resolve();
      expect(restoredIds).toEqual(["t-1"]);
    } finally {
      toastCapture.dispose();
    }
  });

  test("bulkDeleteWorkspaceThreads deletes selected active threads and resets active view", async () => {
    startShellLifecycleForTests();
    const queryClient = new QueryClient();
    const t1 = makeThread({ id: "t-1" });
    const t2 = makeThread({ id: "t-2" });
    queryClient.setQueryData(THREADS_QUERY_KEY, [t1, t2]);
    useNavigationStore.getState().selectThread("t-1", "ws-main");
    useDraftStore.getState().setThreadDraft("t-1", "stale draft");

    let deletedIdsInput: string[] = [];
    installTestTransports({
      agent: {
        deleteThreadsBatch: async (ids) => {
          deletedIdsInput = ids;
          return {
            deletedThreadIds: ids,
            skippedThreadIds: [],
            stoppedActiveTurns: 1,
            closedPendingInteractions: 0,
            reclaimedPages: 2,
          };
        },
      },
    });

    const result = await bulkDeleteWorkspaceThreads(["t-1", "t-2"], {
      queryClient,
    });

    expect(deletedIdsInput).toEqual(["t-1", "t-2"]);
    expect(result?.deletedThreadIds).toEqual(["t-1", "t-2"]);
    expect(useDraftStore.getState().threadDrafts["t-1"]).toBeUndefined();
    expect(useNavigationStore.getState().activeThreadId).toBeNull();
  });
});
