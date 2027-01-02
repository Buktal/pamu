/**
 * Unit and render tests for sidebar status/tag filtering, Shift-range multi-select,
 * inline tag chips, sticky bulk action bar, and active batch delete preview.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { Thread, Workspace } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarBulkActionBar } from "@/features/shell/sidebar/bulk/SidebarBulkActionBar";
import {
  SidebarFilterEmptyState,
  SidebarFilterStrip,
} from "@/features/shell/sidebar/bulk/SidebarFilterStrip";
import {
  applySelectionToggle,
  collectActiveTagCounts,
  computeTagMembership,
  threadMatchesStatusFilter,
  threadMatchesTagFilter,
  validateThreadTagInput,
} from "@/features/shell/sidebar/bulk/sidebarFilterUtils";
import { SidebarThreadRow } from "@/features/shell/sidebar/SidebarThreadRow";
import { groupThreadsByWorkspace } from "@/features/workspace/workspaceUtils";
import i18n from "@/i18n";

function makeWorkspace(id: string, name: string): Workspace {
  return {
    id,
    name,
    path: `/repo/${name}`,
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1_700_000_000_000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  };
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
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
    instanceDisplayName: "Claude Code",
    instanceAccentColor: "orange",
    instanceDeleted: false,
    title: "Implement sidebar filters",
    isTitleLocked: false,
    nativeSessionId: null,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    sideChatParentThreadId: null,
    origin: "desktop",
    mcpCallerLabel: null,
    mcpParentThreadId: null,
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
    tags: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function renderHtml(node: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>{node}</TooltipProvider>
    </I18nextProvider>,
  );
}

afterEach(async () => {
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

describe("sidebarFilterUtils", () => {
  test("validates tag trimming and 32-character cap", () => {
    expect(validateThreadTagInput("   ")).toEqual({
      ok: false,
      reason: "empty",
    });
    expect(validateThreadTagInput("  bugfix  ")).toEqual({
      ok: true,
      tag: "bugfix",
    });
    expect(validateThreadTagInput("a".repeat(32))).toEqual({
      ok: true,
      tag: "a".repeat(32),
    });
    expect(validateThreadTagInput("a".repeat(33))).toEqual({
      ok: false,
      reason: "too-long",
    });
  });

  test("collects active tag counts case-insensitively and excludes archived threads", () => {
    const threads = [
      makeThread({ id: "t-1", tags: ["bugfix", "BugFix", "release"] }),
      makeThread({ id: "t-2", tags: ["bugfix", "ui"] }),
      makeThread({
        id: "t-3",
        archivedAt: 1_700_000_100_000,
        tags: ["archived-only", "bugfix"],
      }),
    ];

    expect(collectActiveTagCounts(threads)).toEqual([
      { key: "bugfix", label: "bugfix", count: 2 },
      { key: "release", label: "release", count: 1 },
      { key: "ui", label: "ui", count: 1 },
    ]);
  });

  test("combines status and tag filters with workspace grouping", () => {
    const ws1 = makeWorkspace("ws-1", "pamu");
    const ws2 = makeWorkspace("ws-2", "docs");
    const tPinnedTagged = makeThread({
      id: "t-1",
      workspaceId: "ws-1",
      pinnedAt: 1_700_000_500_000,
      tags: ["BugFix", "release"],
    });
    const tRunning = makeThread({
      id: "t-2",
      workspaceId: "ws-1",
      tags: ["bugfix"],
    });
    const tOtherWs = makeThread({
      id: "t-3",
      workspaceId: "ws-2",
      workspace: "/repo/docs",
      tags: ["docs"],
    });

    expect(threadMatchesStatusFilter(tPinnedTagged, "pinned", "idle")).toBe(
      true,
    );
    expect(threadMatchesStatusFilter(tRunning, "running", "running")).toBe(
      true,
    );
    expect(
      threadMatchesStatusFilter(tRunning, "waiting", "pending-approval"),
    ).toBe(true);
    expect(
      threadMatchesStatusFilter(tRunning, "unread", "unread-complete"),
    ).toBe(true);
    expect(threadMatchesTagFilter(tPinnedTagged, new Set(["bugfix"]))).toBe(
      true,
    );

    const grouped = groupThreadsByWorkspace(
      [ws1, ws2],
      [tPinnedTagged, tRunning, tOtherWs],
      "",
      {
        hasActiveFilter: true,
        threadPredicate: (thread) =>
          threadMatchesStatusFilter(thread, "pinned", "idle") &&
          threadMatchesTagFilter(thread, new Set(["bugfix"])),
      },
    );

    expect(grouped.groups.map((g) => g.workspace.id)).toEqual(["ws-1"]);
    expect(grouped.groups[0]?.threads.map((t) => t.id)).toEqual(["t-1"]);
  });

  test("supports Shift-range selection in forward and reverse order", () => {
    const ordered = ["t-1", "t-2", "t-3", "t-4"];
    const first = applySelectionToggle({
      orderedIds: ordered,
      current: new Set(),
      anchorId: null,
      targetId: "t-2",
      shiftKey: false,
    });
    expect([...first.nextSelected]).toEqual(["t-2"]);
    expect(first.nextAnchorId).toBe("t-2");

    const rangeForward = applySelectionToggle({
      orderedIds: ordered,
      current: first.nextSelected,
      anchorId: first.nextAnchorId,
      targetId: "t-4",
      shiftKey: true,
    });
    expect([...rangeForward.nextSelected].sort()).toEqual([
      "t-2",
      "t-3",
      "t-4",
    ]);

    const rangeBackward = applySelectionToggle({
      orderedIds: ordered,
      current: new Set(["t-3"]),
      anchorId: "t-3",
      targetId: "t-1",
      shiftKey: true,
    });
    expect([...rangeBackward.nextSelected].sort()).toEqual([
      "t-1",
      "t-2",
      "t-3",
    ]);
  });

  test("computes tag membership across bulk-selected threads", () => {
    const membership = computeTagMembership([
      makeThread({ id: "t-1", tags: ["bugfix", "release"] }),
      makeThread({ id: "t-2", tags: ["bugfix"] }),
    ]);
    expect(membership).toEqual([
      { key: "bugfix", label: "bugfix", count: 2, state: "all" },
      { key: "release", label: "release", count: 1, state: "some" },
    ]);
  });
});

describe("Sidebar filter, tag chip, and bulk action rendering", () => {
  test("renders status filter pills, tag filter chips, and clear-filter empty state", async () => {
    await i18n.changeLanguage("en-US");
    const stripHtml = renderHtml(
      <SidebarFilterStrip
        statusFilter="running"
        selectedTagKeys={new Set(["bugfix"])}
        tagCounts={[
          { key: "bugfix", label: "bugfix", count: 3 },
          { key: "release", label: "release", count: 1 },
        ]}
        onSelectStatus={() => {}}
        onToggleTag={() => {}}
      />,
    );
    expect(stripHtml).toContain("sidebar-status-filter-all");
    expect(stripHtml).toContain("sidebar-status-filter-running");
    expect(stripHtml).toContain("sidebar-status-filter-waiting");
    expect(stripHtml).toContain("sidebar-status-filter-unread");
    expect(stripHtml).toContain("sidebar-status-filter-pinned");
    expect(stripHtml).toContain("sidebar-tag-filter-bugfix");
    expect(stripHtml).toContain("release");

    const emptyHtml = renderHtml(
      <SidebarFilterEmptyState onClearFilters={() => {}} />,
    );
    expect(emptyHtml).toContain("sidebar-clear-filters-button");
    expect(emptyHtml).toContain("Clear filters");
  });

  test("renders inline tag chips (max 2 + overflow) and checkbox in selection mode", async () => {
    await i18n.changeLanguage("en-US");
    const thread = makeThread({
      id: "t-tagged",
      tags: ["bugfix", "release", "urgent"],
    });
    const html = renderHtml(
      <SidebarThreadRow
        thread={thread}
        isSelected={false}
        selectionMode
        isMultiSelected
        locale="en-US"
        nowMs={1_700_000_060_000}
        onSelect={() => {}}
        onToggleMultiSelect={() => {}}
        onRename={async () => true}
        onEditTags={() => {}}
        onTogglePin={async () => {}}
        onArchive={async () => {}}
        onRequestDelete={() => {}}
      />,
    );
    expect(html).toContain("sidebar-thread-checkbox-t-tagged");
    expect(html).toContain("#bugfix");
    expect(html).toContain("#release");
    expect(html).toContain("+1");
    expect(html).not.toContain("sidebar-thread-hover-archive");
  });

  test("renders sticky bulk action bar with count and Archive/Tag/Delete/Cancel buttons", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderHtml(
      <SidebarBulkActionBar
        selectedCount={2}
        visibleCount={5}
        allVisibleSelected={false}
        someVisibleSelected
        onToggleSelectAll={() => {}}
        onArchiveSelected={() => {}}
        onTagSelected={() => {}}
        onDeleteSelected={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(html).toContain("2 selected");
    expect(html).toContain("sidebar-bulk-archive");
    expect(html).toContain("sidebar-bulk-tag");
    expect(html).toContain("sidebar-bulk-delete");
    expect(html).toContain("sidebar-bulk-cancel");
  });
});
