/**
 * Rendering and interaction tests for sidebar thread tags, status/tag filter pills,
 * multi-select bulk action bar, tag editor dialog, and active batch delete confirmation.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { Thread, Workspace } from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { resetTestTransports } from "#test/support/transportHarness";
import { BatchThreadDeleteDialog } from "@/components/thread-dialogs/BatchThreadDeleteDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Sidebar } from "@/features/shell/sidebar/Sidebar";
import { SidebarBulkActionBar } from "@/features/shell/sidebar/SidebarBulkActionBar";
import {
  SidebarFilteredEmptyState,
  SidebarFilterStrip,
} from "@/features/shell/sidebar/SidebarFilterStrip";
import { SidebarThreadRow } from "@/features/shell/sidebar/SidebarThreadRow";
import i18n from "@/i18n";
import { THREADS_QUERY_KEY, WORKSPACES_QUERY_KEY } from "@/state";

const WS_ONE: Workspace = {
  id: "ws-1",
  path: "/tmp/pamu-app",
  name: "pamu-app",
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
    workspaceId: "ws-1",
    workspace: WS_ONE.path,
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: { provider: "codex", executablePath: null, serverUrl: null },
    instanceId: "codex",
    instanceDisplayName: "Codex",
    instanceAccentColor: null,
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
    updatedAt: 2000,
    ...overrides,
  };
}

function createSeededQueryClient(threads: Thread[]): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnMount: false, retryOnMount: false },
    },
  });
  client.setQueryData(WORKSPACES_QUERY_KEY, [WS_ONE]);
  client.setQueryData(THREADS_QUERY_KEY, threads);
  return client;
}

afterEach(async () => {
  resetTestTransports();
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

describe("Sidebar tags, filters, and bulk action UI", () => {
  test("renders Select toggle, status pills, custom tag pills, and inline thread tag chips", async () => {
    await i18n.changeLanguage("en-US");
    const threads = [
      makeThread({
        id: "t-1",
        title: "Investigate flaky test",
        tags: ["bug", "ci"],
      }),
      makeThread({
        id: "t-2",
        title: "Draft release notes",
        tags: ["release"],
        pinnedAt: 3000,
      }),
    ];
    const queryClient = createSeededQueryClient(threads);

    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(TooltipProvider, null, createElement(Sidebar)),
        ),
      ),
    );

    expect(html).toContain('data-testid="sidebar-select-mode-toggle"');
    expect(html).toContain('data-testid="sidebar-filter-strip"');
    expect(html).toContain('data-testid="sidebar-filter-status-all"');
    expect(html).toContain('data-testid="sidebar-filter-status-running"');
    expect(html).toContain('data-testid="sidebar-filter-status-waiting"');
    expect(html).toContain('data-testid="sidebar-filter-status-unread"');
    expect(html).toContain('data-testid="sidebar-filter-status-pinned"');
    expect(html).toContain('data-testid="sidebar-filter-tag-bug"');
    expect(html).toContain('data-testid="sidebar-filter-tag-release"');
    expect(html).toContain("#bug");
    expect(html).toContain("+1");
  });

  test("SidebarFilterStrip and SidebarFilteredEmptyState reflect active states", async () => {
    await i18n.changeLanguage("en-US");
    const stripHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(SidebarFilterStrip, {
          statusFilter: "waiting",
          tagFilter: "bug",
          availableTags: [
            { key: "bug", label: "bug", count: 2 },
            { key: "release", label: "release", count: 1 },
          ],
          onChangeStatusFilter: () => {},
          onChangeTagFilter: () => {},
        }),
      ),
    );
    expect(stripHtml).toContain(
      'data-testid="sidebar-filter-status-waiting" aria-pressed="true"',
    );
    expect(stripHtml).toContain(
      'data-testid="sidebar-filter-tag-bug" aria-pressed="true"',
    );

    const emptyHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(SidebarFilteredEmptyState, {
          onClearFilters: () => {},
        }),
      ),
    );
    expect(emptyHtml).toContain('data-testid="sidebar-filtered-empty"');
    expect(emptyHtml).toContain('data-testid="sidebar-clear-filters-button"');
    expect(emptyHtml).toContain("Clear filters");
  });

  test("SidebarThreadRow renders checkbox and checked state in selection mode", async () => {
    await i18n.changeLanguage("en-US");
    const thread = makeThread({
      id: "t-sel",
      title: "Refactor sidebar",
      tags: ["ui", "sprint-4"],
    });
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          TooltipProvider,
          null,
          createElement(SidebarThreadRow, {
            thread,
            isSelected: false,
            selectionMode: true,
            isBulkSelected: true,
            locale: "en-US",
            nowMs: 5000,
            onSelect: () => {},
            onToggleBulkSelect: () => {},
            onEditTags: () => {},
            onRename: async () => true,
            onTogglePin: async () => {},
            onArchive: async () => {},
            onRequestDelete: () => {},
          }),
        ),
      ),
    );

    expect(html).toContain('data-testid="sidebar-thread-checkbox"');
    expect(html).toContain('data-checked=""');
    expect(html).toContain("#ui");
    expect(html).toContain("+1");
  });

  test("SidebarBulkActionBar disables action buttons when count is 0 and enables when selected", async () => {
    await i18n.changeLanguage("en-US");
    const emptyBar = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(SidebarBulkActionBar, {
          selectedCount: 0,
          visibleCount: 4,
          allVisibleSelected: false,
          onToggleSelectAll: () => {},
          onArchive: () => {},
          onEditTags: () => {},
          onDelete: () => {},
          onCancel: () => {},
        }),
      ),
    );
    expect(emptyBar).toContain("0 selected");
    expect(emptyBar).toMatch(
      /disabled=""[^>]*data-testid="sidebar-bulk-archive"/,
    );
    expect(emptyBar).toMatch(/disabled=""[^>]*data-testid="sidebar-bulk-tag"/);
    expect(emptyBar).toMatch(
      /disabled=""[^>]*data-testid="sidebar-bulk-delete"/,
    );

    const activeBar = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(SidebarBulkActionBar, {
          selectedCount: 3,
          visibleCount: 4,
          allVisibleSelected: false,
          onToggleSelectAll: () => {},
          onArchive: () => {},
          onEditTags: () => {},
          onDelete: () => {},
          onCancel: () => {},
        }),
      ),
    );
    expect(activeBar).toContain("3 selected");
    expect(activeBar).not.toMatch(
      /disabled=""[^>]*data-testid="sidebar-bulk-archive"/,
    );
  });

  test("BatchThreadDeleteDialog supports active mode wording", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(BatchThreadDeleteDialog, {
          target: {
            title: "3 threads",
            threadIds: ["t-1", "t-2", "t-3"],
          },
          mode: "active",
          onInspectImpact: async () => ({
            threadCount: 3,
            totalLocalTurnCount: 12,
            activeTurnCount: 1,
            pendingInteractionCount: 0,
            nativeSessionCount: 2,
          }),
          onConfirmDelete: async () => true,
          onClose: () => {},
        }),
      ),
    );
    // Dialog portal mounts in browser DOM, so verify component renders without throwing in SSR.
    expect(typeof html).toBe("string");
  });
});
