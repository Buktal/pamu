/**
 * Unit, markup, and transport-backed tests for sidebar thread tags, status/tag filters,
 * multi-select range logic, bulk action bar, and workspace bulk commands.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { Thread, Workspace } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarBulkActionBar } from "@/features/shell/sidebar/bulk/SidebarBulkActionBar";
import { SidebarFilterBar } from "@/features/shell/sidebar/bulk/SidebarFilterBar";
import {
  collectSidebarTags,
  computeMultiSelectUpdate,
  deduplicateThreadTags,
  filterSidebarWorkspaceGroups,
  normalizeThreadTagInput,
} from "@/features/shell/sidebar/bulk/sidebarFilterUtils";
import { SidebarThreadRow } from "@/features/shell/sidebar/SidebarThreadRow";
import {
  batchArchiveWorkspaceThreads,
  batchDeleteWorkspaceThreads,
  batchUpdateWorkspaceThreadTags,
  updateWorkspaceThreadTags,
} from "@/features/workspace/workspaceThreadBatchCommands";
import i18n from "@/i18n";
import type { ThreadLiveStatus } from "@/state";

afterEach(() => {
  resetTestTransports();
});

function makeWorkspace(id: string, name: string): Workspace {
  return {
    id,
    name,
    path: `/tmp/${name}`,
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
    lastOpenedAt: 1_750_000_000_000,
  };
}

function makeThread(id: string, overrides: Partial<Thread> = {}): Thread {
  return {
    id,
    workspaceId: "ws-1",
    workspace: "/tmp/pamu",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "claude",
      instanceId: "claude-default",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "claude-default",
    instanceDisplayName: "Claude",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: `Thread ${id}`,
    isTitleLocked: false,
    nativeSessionId: null,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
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
    tags: [],
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_000_000,
    ...overrides,
  };
}

describe("sidebarFilterUtils", () => {
  test("normalizes, validates 32-char cap, and case-insensitively deduplicates tags", () => {
    expect(normalizeThreadTagInput("  #BugFix  ")).toBe("BugFix");
    expect(normalizeThreadTagInput("   ")).toBeNull();
    expect(normalizeThreadTagInput("a".repeat(33))).toBeNull();
    expect(
      deduplicateThreadTags(["#BugFix", "bugfix", "Release", "RELEASE", " "]),
    ).toEqual(["BugFix", "Release"]);
  });

  test("collects tags by frequency and filters groups by status and tag intersection", () => {
    const ws = makeWorkspace("ws-1", "pamu");
    const tRun = makeThread("t-run", { tags: ["bugfix", "release"] });
    const tWait = makeThread("t-wait", { tags: ["BugFix"] });
    const tPin = makeThread("t-pin", { pinnedAt: 123, tags: ["review"] });
    const tUnread = makeThread("t-unread", { tags: ["release"] });
    const statusMap: Record<string, ThreadLiveStatus> = {
      "t-run": "running",
      "t-wait": "pending-approval",
      "t-pin": "idle",
      "t-unread": "unread-complete",
    };

    const collected = collectSidebarTags([tRun, tWait, tPin, tUnread]);
    expect(collected.map((entry) => [entry.key, entry.count])).toEqual([
      ["bugfix", 2],
      ["release", 2],
      ["review", 1],
    ]);

    const groups = [{ workspace: ws, threads: [tRun, tWait, tPin, tUnread] }];
    const resolveStatus = (id: string): ThreadLiveStatus =>
      statusMap[id] ?? "idle";

    expect(
      filterSidebarWorkspaceGroups(
        groups,
        resolveStatus,
        "running",
        new Set(),
      ).flatMap((g) => g.threads.map((t) => t.id)),
    ).toEqual(["t-run"]);

    expect(
      filterSidebarWorkspaceGroups(
        groups,
        resolveStatus,
        "waiting",
        new Set(),
      ).flatMap((g) => g.threads.map((t) => t.id)),
    ).toEqual(["t-wait"]);

    expect(
      filterSidebarWorkspaceGroups(
        groups,
        resolveStatus,
        "unread",
        new Set(),
      ).flatMap((g) => g.threads.map((t) => t.id)),
    ).toEqual(["t-unread"]);

    expect(
      filterSidebarWorkspaceGroups(
        groups,
        resolveStatus,
        "pinned",
        new Set(),
      ).flatMap((g) => g.threads.map((t) => t.id)),
    ).toEqual(["t-pin"]);

    expect(
      filterSidebarWorkspaceGroups(
        groups,
        resolveStatus,
        "all",
        new Set(["bugfix", "release"]),
      ).flatMap((g) => g.threads.map((t) => t.id)),
    ).toEqual(["t-run"]);

    expect(
      filterSidebarWorkspaceGroups(
        groups,
        resolveStatus,
        "pinned",
        new Set(["bugfix"]),
      ),
    ).toEqual([]);
  });

  test("computes single toggle and Shift-range selection across ordered visible IDs", () => {
    const ordered = ["t1", "t2", "t3", "t4"];
    const first = computeMultiSelectUpdate({
      orderedVisibleIds: ordered,
      currentSelection: new Set(),
      anchorId: null,
      targetId: "t2",
      shiftKey: false,
    });
    expect([...first.nextSelection]).toEqual(["t2"]);
    expect(first.nextAnchorId).toBe("t2");

    const range = computeMultiSelectUpdate({
      orderedVisibleIds: ordered,
      currentSelection: first.nextSelection,
      anchorId: first.nextAnchorId,
      targetId: "t4",
      shiftKey: true,
    });
    expect([...range.nextSelection].sort()).toEqual(["t2", "t3", "t4"]);

    const untoggle = computeMultiSelectUpdate({
      orderedVisibleIds: ordered,
      currentSelection: range.nextSelection,
      anchorId: range.nextAnchorId,
      targetId: "t3",
      shiftKey: false,
    });
    expect([...untoggle.nextSelection].sort()).toEqual(["t2", "t4"]);
  });
});

describe("Sidebar tag chips, filter bar, and bulk action bar markup", () => {
  test("renders status pills and active tag pills in SidebarFilterBar", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SidebarFilterBar
          statusFilter="running"
          availableTags={[
            { key: "bugfix", label: "bugfix", count: 2 },
            { key: "release", label: "release", count: 1 },
          ]}
          selectedTagKeys={new Set(["bugfix"])}
          onChangeStatusFilter={() => {}}
          onToggleTagFilter={() => {}}
        />
      </I18nextProvider>,
    );

    expect(html).toContain('data-testid="sidebar-filter-status-running"');
    expect(html).toContain('data-testid="sidebar-filter-status-waiting"');
    expect(html).toContain('data-testid="sidebar-filter-tag-bugfix"');
    expect(html).toContain("#bugfix");
    expect(html).toContain("#release");
  });

  test("renders inline tag chips and selection checkbox in SidebarThreadRow", () => {
    const thread = makeThread("th-1", { tags: ["bugfix", "release"] });

    const normalHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <SidebarThreadRow
            thread={thread}
            isSelected={false}
            locale="en-US"
            nowMs={1_750_000_000_000}
            onSelect={() => {}}
            onRename={async () => true}
            onTogglePin={async () => {}}
            onArchive={async () => {}}
            onRequestDelete={() => {}}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );

    expect(normalHtml).toContain('data-testid="sidebar-thread-tags"');
    expect(normalHtml).toContain("#bugfix");
    expect(normalHtml).toContain("+1");
    expect(normalHtml).not.toContain(
      'data-testid="sidebar-thread-checkbox-th-1"',
    );

    const selectHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <SidebarThreadRow
            thread={thread}
            isSelected={false}
            selectionMode
            isMultiSelected
            locale="en-US"
            nowMs={1_750_000_000_000}
            onSelect={() => {}}
            onToggleMultiSelect={() => {}}
            onRename={async () => true}
            onTogglePin={async () => {}}
            onArchive={async () => {}}
            onRequestDelete={() => {}}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );

    expect(selectHtml).toContain('data-testid="sidebar-thread-checkbox-th-1"');
    expect(selectHtml).toContain('data-multi-selected="true"');
  });

  test("renders selected count and bulk actions in SidebarBulkActionBar", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SidebarBulkActionBar
          selectedCount={3}
          visibleCount={5}
          allVisibleSelected={false}
          onToggleSelectAll={() => {}}
          onArchiveSelected={() => {}}
          onTagSelected={() => {}}
          onDeleteSelected={() => {}}
          onCancel={() => {}}
        />
      </I18nextProvider>,
    );

    expect(html).toContain('data-testid="sidebar-bulk-action-bar"');
    expect(html).toContain('data-testid="sidebar-bulk-archive"');
    expect(html).toContain('data-testid="sidebar-bulk-tag"');
    expect(html).toContain('data-testid="sidebar-bulk-delete"');
    expect(html).toContain('data-testid="sidebar-bulk-cancel"');
  });
});

describe("Workspace bulk tag, archive, and delete commands", () => {
  test("dispatches single tag update, batch tag update, batch archive, and batch delete via transport", async () => {
    const calls: string[] = [];
    installTestTransports({
      agent: {
        setThreadTags: async ({ threadId, tags }) => {
          calls.push(`setThreadTags:${threadId}:${tags.join(",")}`);
          return makeThread(threadId, { tags });
        },
        batchUpdateThreadTags: async ({ threadIds, addTags, removeTags }) => {
          calls.push(
            `batchTags:${threadIds.join(",")}:+${addTags.join(",")}:-${removeTags.join(",")}`,
          );
          return {
            updatedThreads: threadIds.map((id) =>
              makeThread(id, { tags: addTags }),
            ),
            skippedThreadIds: [],
          };
        },
        batchArchiveThreads: async (threadIds) => {
          calls.push(`batchArchive:${threadIds.join(",")}`);
          return {
            archivedThreadIds: [threadIds[0] ?? ""],
            skippedThreadIds: threadIds.slice(1),
          };
        },
        deleteThreads: async (threadIds) => {
          calls.push(`deleteThreads:${threadIds.join(",")}`);
          return {
            deletedThreadIds: threadIds,
            skippedThreadIds: [],
            reclaimedPages: 2,
          };
        },
      },
    });

    const single = await updateWorkspaceThreadTags("t1", ["bugfix"]);
    expect(single?.tags).toEqual(["bugfix"]);

    const batchTag = await batchUpdateWorkspaceThreadTags(
      ["t1", "t2"],
      ["release"],
      ["bugfix"],
    );
    expect(batchTag?.updatedThreads.length).toBe(2);

    const archived = await batchArchiveWorkspaceThreads(["t1", "t-running"]);
    expect(archived?.archivedThreadIds).toEqual(["t1"]);
    expect(archived?.skippedThreadIds).toEqual(["t-running"]);

    const deleted = await batchDeleteWorkspaceThreads(["t1", "t2"]);
    expect(deleted?.deletedThreadIds).toEqual(["t1", "t2"]);

    expect(calls).toEqual([
      "setThreadTags:t1:bugfix",
      "batchTags:t1,t2:+release:-bugfix",
      "batchArchive:t1,t-running",
      "deleteThreads:t1,t2",
    ]);
  });
});
