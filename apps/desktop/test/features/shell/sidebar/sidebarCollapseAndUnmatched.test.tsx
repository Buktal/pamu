/**
 * Regression tests for sidebar workspace group collapse persistence in `layoutStore`,
 * single-shot active-thread auto-expansion, and `unmatchedThreads` fallback group rendering.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { Thread, Workspace } from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Sidebar } from "@/features/shell/sidebar/Sidebar";
import { findOwningSidebarGroupId } from "@/features/shell/sidebar/SidebarWorkspaceList";
import i18n from "@/i18n";
import {
  THREADS_QUERY_KEY,
  UNMATCHED_THREADS_GROUP_ID,
  useLayoutStore,
  useNavigationStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";

const WS_ONE: Workspace = {
  id: "ws-1",
  path: "/repo/alpha",
  name: "alpha",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 2_000,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
  autoRunWorktreeSetup: false,
};

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    workspaceId: "ws-1",
    workspace: "/repo/alpha",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: { provider: "claude", executablePath: null, serverUrl: null },
    instanceId: "claude",
    instanceDisplayName: "Claude Code",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Alpha chat",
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
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function createSeededClient(
  workspaces: Workspace[],
  threads: Thread[],
): QueryClient {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnMount: false, retryOnMount: false },
    },
  });
  queryClient.setQueryData(WORKSPACES_QUERY_KEY, workspaces);
  queryClient.setQueryData(THREADS_QUERY_KEY, threads);
  return queryClient;
}

async function renderSidebarHtml(
  locale: "en-US" | "zh-CN",
  queryClient: QueryClient,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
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
}

afterEach(async () => {
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

describe("Sidebar collapse persistence and unmatchedThreads fallback group", () => {
  test("reads persisted collapsed workspace state from layoutStore across remounts", async () => {
    const queryClient = createSeededClient([WS_ONE], [makeThread()]);

    // Expanded by default: thread title is rendered.
    const expandedHtml = await renderSidebarHtml("en-US", queryClient);
    expect(expandedHtml).toContain("Alpha chat");

    // Collapse ws-1 in layoutStore (survives unmount/remount like visiting Settings).
    useLayoutStore.getState().setWorkspaceCollapsed("ws-1", true);
    const collapsedHtml = await renderSidebarHtml("en-US", queryClient);
    expect(collapsedHtml).toContain("alpha");
    expect(collapsedHtml).toContain('aria-expanded="false"');
  });

  test("renders unmatchedThreads fallback group alongside workspaces and when no workspaces exist", async () => {
    const orphanThread = makeThread({
      id: "thread-orphan",
      workspaceId: null,
      workspace: "/deleted/scratch",
      title: "Unassigned MCP chat",
    });

    // Case 1: Alongside registered workspaces.
    const withWorkspaces = createSeededClient(
      [WS_ONE],
      [makeThread(), orphanThread],
    );
    const htmlEn = await renderSidebarHtml("en-US", withWorkspaces);
    expect(htmlEn).toContain('data-testid="sidebar-unmatched-threads-group"');
    expect(htmlEn).toContain("Other chats");
    expect(htmlEn).toContain("Unassigned MCP chat");
    expect(htmlEn).toContain("Alpha chat");

    const htmlZh = await renderSidebarHtml("zh-CN", withWorkspaces);
    expect(htmlZh).toContain('data-testid="sidebar-unmatched-threads-group"');
    expect(htmlZh).toContain("其他对话");
    expect(htmlZh).toContain("Unassigned MCP chat");

    // Case 2: Zero workspaces exist, yet an unmatched thread still exists -> must NOT show empty workspaces notice.
    const onlyOrphan = createSeededClient([], [orphanThread]);
    const onlyOrphanHtml = await renderSidebarHtml("en-US", onlyOrphan);
    expect(onlyOrphanHtml).toContain(
      'data-testid="sidebar-unmatched-threads-group"',
    );
    expect(onlyOrphanHtml).toContain("Unassigned MCP chat");
    expect(onlyOrphanHtml).not.toContain("No workspaces yet");

    // Case 3: No unmatched threads -> fallback group is omitted.
    const noOrphans = createSeededClient([WS_ONE], [makeThread()]);
    const noOrphansHtml = await renderSidebarHtml("en-US", noOrphans);
    expect(noOrphansHtml).not.toContain(
      'data-testid="sidebar-unmatched-threads-group"',
    );
  });

  test("resolves owning sidebar group ID across workspace groups and unmatched fallback group", () => {
    const normalThread = makeThread({ id: "t-ws" });
    const orphanThread = makeThread({
      id: "t-orphan",
      workspaceId: null,
      workspace: "/deleted/scratch",
    });
    const groups = [{ workspace: WS_ONE, threads: [normalThread] }];

    expect(findOwningSidebarGroupId(groups, [orphanThread], "t-ws")).toBe(
      "ws-1",
    );
    expect(findOwningSidebarGroupId(groups, [orphanThread], "t-orphan")).toBe(
      UNMATCHED_THREADS_GROUP_ID,
    );
    expect(
      findOwningSidebarGroupId(groups, [orphanThread], "t-missing"),
    ).toBeNull();
    expect(findOwningSidebarGroupId(groups, [orphanThread], null)).toBeNull();

    // Selecting an orphan thread opens the collapsed unmatched group once via layoutStore.
    useLayoutStore
      .getState()
      .setWorkspaceCollapsed(UNMATCHED_THREADS_GROUP_ID, true);
    useNavigationStore.getState().selectThread("t-orphan", null);
    const owner = findOwningSidebarGroupId(
      groups,
      [orphanThread],
      useNavigationStore.getState().activeThreadId,
    );
    useLayoutStore
      .getState()
      .autoExpandWorkspaceForActiveThread("t-orphan", owner);
    expect(
      useLayoutStore.getState().collapsedWorkspaceIds[
        UNMATCHED_THREADS_GROUP_ID
      ],
    ).toBeUndefined();
  });
});
