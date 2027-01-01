/**
 * Rendering and settings-store tests for Settings -> Archive Management.
 * Covers bare H1 header, top flat auto-archive card (retention selectable while off),
 * transparent dashed empty state, lazy-unmounted collapsed groups, clean 2-line rows,
 * and optimistic persistence of `autoArchiveEnabled` / `autoArchiveAfterDays`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ArchivedThreadsPage,
  ArchivedWorkspaceCount,
  DesktopSettings,
  Thread,
  Workspace,
} from "@pamu/contracts";
import {
  type InfiniteData,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ArchiveManagementSection } from "@/features/settings/archive";
import { AutoArchiveSettingsCardView } from "@/features/settings/archive/AutoArchiveSettingsCard";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import i18n from "@/i18n";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  isAutoArchiveRetentionDays,
  useSettingsStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

const WS_ONE: Workspace = {
  id: "ws-1",
  path: "D:\\Project\\One",
  name: "One",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 2000,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
  autoRunWorktreeSetup: false,
};

const WS_TWO: Workspace = {
  id: "ws-2",
  path: "D:\\Project\\Two",
  name: "Two",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 1000,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
  autoRunWorktreeSetup: false,
};

// Creates a minimal archived thread fixture for static markup checks.
function makeArchivedThread(
  overrides: Partial<Thread> & { id: string },
): Thread {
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
    title: `Archived ${overrides.id}`,
    isTitleLocked: true,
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
    archivedAt: 5000,
    createdAt: Date.UTC(2026, 4, 10, 8, 0),
    updatedAt: Date.UTC(2026, 4, 15, 9, 30),
    ...overrides,
  };
}

// Builds a paginated ArchivedThreadsPage fixture from a list of archived threads.
function makeArchivedPage(
  items: Thread[],
  overrides?: Partial<ArchivedThreadsPage>,
): ArchivedThreadsPage {
  const counts = new Map<string | null, number>();
  for (const thread of items) {
    const key = thread.workspaceId ?? null;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const workspaceCounts: ArchivedWorkspaceCount[] = [...counts.entries()].map(
    ([workspaceId, count]) => ({ workspaceId, count }),
  );
  return {
    items,
    totalCount: items.length,
    hasMore: false,
    workspaceCounts,
    ...overrides,
  };
}

// Renders an element in the given locale with a pre-populated React Query cache.
async function renderArchive(
  locale: "zh-CN" | "en-US",
  element: ReactElement,
  cache?: {
    workspaces: Workspace[];
    archivedThreads?: Thread[];
    archivedPage?: ArchivedThreadsPage;
  },
  options?: { simulateArchiveError?: boolean },
): Promise<string> {
  await i18n.changeLanguage(locale);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        ...(options?.simulateArchiveError
          ? { refetchOnMount: false, retryOnMount: false }
          : {}),
      },
    },
  });
  if (cache) {
    queryClient.setQueryData(WORKSPACES_QUERY_KEY, cache.workspaces);
    const page =
      cache.archivedPage ??
      (cache.archivedThreads !== undefined
        ? makeArchivedPage(cache.archivedThreads)
        : undefined);
    if (page !== undefined) {
      const infiniteData: InfiniteData<ArchivedThreadsPage, number> = {
        pages: [page],
        pageParams: [0],
      };
      queryClient.setQueryData(ARCHIVED_THREADS_QUERY_KEY, infiniteData);
    }
  }
  if (options?.simulateArchiveError) {
    try {
      await queryClient.fetchQuery({
        queryKey: ARCHIVED_THREADS_QUERY_KEY,
        queryFn: () => Promise.reject(new Error("archive query failed")),
        retry: false,
      });
    } catch {
      // Expected rejection seeds the query cache error state for static markup rendering.
    }
    queryClient
      .getQueryCache()
      .find({ queryKey: ARCHIVED_THREADS_QUERY_KEY })
      ?.setState({
        status: "error",
        error: new Error("archive query failed"),
        fetchStatus: "idle",
      });
  }
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(TooltipProvider, null, element),
      ),
    ),
  );
}

afterEach(() => {
  resetTestTransports();
  useSettingsStore.setState({
    hydrated: false,
    settings: DEFAULT_DESKTOP_SETTINGS,
  });
});

describe("ArchiveManagementSection", () => {
  test("renders bare H1, auto-archive card with enabled retention select while off, and transparent dashed empty state", async () => {
    const html = await renderArchive(
      "zh-CN",
      createElement(ArchiveManagementSection),
      { workspaces: [WS_ONE], archivedThreads: [] },
    );

    const headerBlock =
      html.match(/<header[^>]*>[\s\S]*?<\/header>/)?.[0] ?? "";
    expect(headerBlock).toContain("归档管理");
    expect(headerBlock).not.toContain("<button");
    expect(headerBlock).not.toContain("archive-delete-all");

    expect(html).toContain('data-testid="archive-auto-archive-card"');
    expect(html).toContain('data-testid="archive-auto-archive-switch"');
    expect(html).toContain('data-testid="archive-auto-archive-days"');
    expect(html).not.toContain(
      'data-testid="archive-auto-archive-custom-days"',
    );
    expect(html).not.toMatch(
      /data-testid="archive-auto-archive-days"[^>]*disabled=""|disabled=""[^>]*data-testid="archive-auto-archive-days"/,
    );

    const emptyMatch =
      html.match(/<div[^>]*data-testid="archive-empty-state"[^>]*>/)?.[0] ?? "";
    expect(emptyMatch).toContain("border-dashed");
    expect(emptyMatch).toContain("bg-transparent");
    expect(emptyMatch).not.toContain("bg-card");
    expect(html).toContain("暂无已归档对话");
    expect(html).toContain("已归档对话");
  });

  test("auto-expands a single workspace group with clean 2-line rows and strictly 2 row buttons", async () => {
    const html = await renderArchive(
      "en-US",
      createElement(ArchiveManagementSection),
      {
        workspaces: [WS_ONE],
        archivedThreads: [makeArchivedThread({ id: "t-single" })],
      },
    );

    expect(html).toContain('data-testid="archive-thread-row"');
    expect(html).toContain("Archived t-single");
    expect(html).toContain("Codex");
    expect(html).not.toContain('data-testid="archive-row-export"');
    expect(html).not.toContain('data-slot="status-badge"');
    expect(html).not.toContain('data-testid="archive-workspace-filter"');

    const rowHtml =
      html.match(
        /data-testid="archive-thread-row"[\s\S]*?<\/div><\/div>/,
      )?.[0] ?? "";
    const rowButtons = [
      ...rowHtml.matchAll(/data-testid="(archive-row-[^"]+)"/g),
    ].map((match) => match[1]);
    expect(rowButtons).toEqual(["archive-row-delete", "archive-row-restore"]);
  });

  test("keeps multiple workspace groups collapsed by default with zero mounted row DOM", async () => {
    const html = await renderArchive(
      "zh-CN",
      createElement(ArchiveManagementSection),
      {
        workspaces: [WS_ONE, WS_TWO],
        archivedThreads: [
          makeArchivedThread({ id: "t-1", workspaceId: "ws-1" }),
          makeArchivedThread({
            id: "t-2",
            workspaceId: "ws-2",
            workspace: WS_TWO.path,
          }),
        ],
      },
    );

    expect(html).toContain('data-testid="archive-workspace-filter"');
    expect(html).toContain('data-testid="archive-group"');
    expect(html).not.toContain('data-testid="archive-thread-row"');
    expect(html).toContain('data-testid="archive-delete-all"');
  });

  test("highlights auto-archive rows when settings search matches", async () => {
    const html = await renderArchive(
      "zh-CN",
      createElement(AutoArchiveSettingsCardView, {
        autoArchiveEnabled: false,
        autoArchiveAfterDays: 30,
        searchQuery: "保留时长",
        onToggleEnabled: () => {},
        onSelectDays: () => {},
      }),
    );

    expect(html).toMatch(
      /data-testid="auto-archive-days-row"[^>]*data-highlighted="true"|data-highlighted="true"[^>]*data-testid="auto-archive-days-row"/,
    );
  });

  test("persists autoArchiveAfterDays while autoArchiveEnabled is false and toggles autoArchiveEnabled", async () => {
    let persisted: DesktopSettings = { ...DEFAULT_DESKTOP_SETTINGS };
    installTestTransports({
      shell: {
        getDesktopSettings: async () => persisted,
        updateDesktopSettings: async (patch) => {
          persisted = applySettingsPatch(persisted, patch);
          return persisted;
        },
      },
    });

    expect(useSettingsStore.getState().settings.autoArchiveEnabled).toBe(false);
    expect(useSettingsStore.getState().settings.autoArchiveAfterDays).toBe(30);

    expect(await useSettingsStore.getState().setAutoArchiveAfterDays(7)).toBe(
      true,
    );
    expect(useSettingsStore.getState().settings.autoArchiveEnabled).toBe(false);
    expect(useSettingsStore.getState().settings.autoArchiveAfterDays).toBe(7);
    expect(persisted.autoArchiveAfterDays).toBe(7);

    expect(await useSettingsStore.getState().setAutoArchiveEnabled(true)).toBe(
      true,
    );
    expect(useSettingsStore.getState().settings.autoArchiveEnabled).toBe(true);
    expect(useSettingsStore.getState().settings.autoArchiveAfterDays).toBe(7);
  });

  test("renders unfiltered loading state instead of flashing empty state before initial fetch resolves", async () => {
    const html = await renderArchive(
      "zh-CN",
      createElement(ArchiveManagementSection),
      { workspaces: [WS_ONE] },
    );

    expect(html).toContain('role="status"');
    expect(html).toContain("正在加载归档对话…");
    expect(html).not.toContain('data-testid="archive-empty-state"');
  });

  test("renders unfiltered error alert with retry action when the initial archive query fails", async () => {
    const html = await renderArchive(
      "en-US",
      createElement(ArchiveManagementSection),
      { workspaces: [WS_ONE] },
      { simulateArchiveError: true },
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain("Retry");
    expect(html).not.toContain('data-testid="archive-empty-state"');
  });

  test("disables batch delete when unfiltered archive query errors with retained cached rows", async () => {
    const html = await renderArchive(
      "en-US",
      createElement(ArchiveManagementSection),
      {
        workspaces: [WS_ONE],
        archivedThreads: [makeArchivedThread({ id: "t-stale" })],
      },
      { simulateArchiveError: true },
    );

    expect(html).toContain('role="alert"');
    expect(html).toMatch(
      /data-testid="archive-delete-all"[^>]*disabled=""|disabled=""[^>]*data-testid="archive-delete-all"/,
    );
  });

  test("matches archive sidebar navigation item for retention day keywords", async () => {
    await i18n.changeLanguage("zh-CN");
    const translate = (key: string) => i18n.t(key as never) as string;
    expect(
      filterSettingsNavItems("days", translate).map((item) => item.id),
    ).toContain("archive");
    expect(
      filterSettingsNavItems("天数", translate).map((item) => item.id),
    ).toContain("archive");
  });

  test("validates fixed retention presets and falls back to default on non-preset values", async () => {
    for (const preset of [3, 7, 14, 30, 60, 90] as const) {
      expect(isAutoArchiveRetentionDays(preset)).toBe(true);
    }
    for (const nonPreset of [0, 1, 20, 45, 365, Number.NaN]) {
      expect(isAutoArchiveRetentionDays(nonPreset)).toBe(false);
    }

    const htmlInvalid20 = await renderArchive(
      "en-US",
      createElement(AutoArchiveSettingsCardView, {
        autoArchiveEnabled: true,
        autoArchiveAfterDays: 20,
        searchQuery: "",
        onToggleEnabled: () => {},
        onSelectDays: () => {},
      }),
    );
    expect(htmlInvalid20).not.toContain(
      'data-testid="archive-auto-archive-custom-days"',
    );
    expect(htmlInvalid20).toContain("After 30 days");

    const htmlInvalid45 = await renderArchive(
      "en-US",
      createElement(AutoArchiveSettingsCardView, {
        autoArchiveEnabled: true,
        autoArchiveAfterDays: 45,
        searchQuery: "",
        onToggleEnabled: () => {},
        onSelectDays: () => {},
      }),
    );
    expect(htmlInvalid45).toContain("After 30 days");
  });

  test("renders workspace groups inside one unified SettingsCard with a warning badge strictly for unavailable workspaces", async () => {
    const unavailableWorkspace: Workspace = {
      ...WS_TWO,
      available: false,
    };
    const html = await renderArchive(
      "zh-CN",
      createElement(ArchiveManagementSection),
      {
        workspaces: [WS_ONE, unavailableWorkspace],
        archivedThreads: [
          makeArchivedThread({ id: "t-1", workspaceId: "ws-1" }),
          makeArchivedThread({
            id: "t-2",
            workspaceId: "ws-2",
            workspace: unavailableWorkspace.path,
          }),
        ],
      },
    );

    expect(html).toContain('data-testid="archive-groups-card"');
    expect(html).toContain('data-slot="badge"');
    expect(html).toContain("路径已失效");
    const toggleMarkup =
      html.match(/<button[^>]*data-testid="archive-group-toggle"[^>]*>/)?.[0] ??
      "";
    expect(toggleMarkup).not.toBe("");
    expect(toggleMarkup).not.toContain("aria-expanded:bg-hover");
  });

  test("renders group totalCount and Show more control when a single workspace spans multiple SQLite pages", async () => {
    const html = await renderArchive(
      "en-US",
      createElement(ArchiveManagementSection),
      {
        workspaces: [WS_ONE],
        archivedPage: {
          items: [
            makeArchivedThread({ id: "t-p1" }),
            makeArchivedThread({ id: "t-p2" }),
          ],
          totalCount: 75,
          hasMore: true,
          workspaceCounts: [{ workspaceId: "ws-1", count: 75 }],
        },
      },
    );

    expect(html).toContain(">75<");
    expect(html).toContain('data-testid="archive-load-more-page"');
    expect(html).toContain("Show more (73 remaining)");
    expect(html).not.toContain('data-testid="archive-show-more"');
  });

  test("renders workspace filter dropdown from workspaceCounts and card-level Show more when multi-workspace archive has unloaded pages", async () => {
    const html = await renderArchive(
      "en-US",
      createElement(ArchiveManagementSection),
      {
        workspaces: [WS_ONE, WS_TWO],
        archivedPage: {
          items: [makeArchivedThread({ id: "t-p1", workspaceId: "ws-1" })],
          totalCount: 80,
          hasMore: true,
          workspaceCounts: [
            { workspaceId: "ws-1", count: 55 },
            { workspaceId: "ws-2", count: 25 },
          ],
        },
      },
    );

    expect(html).toContain('data-testid="archive-workspace-filter"');
    expect(html).toContain('data-testid="archive-load-more-page"');
    expect(html).toContain("Show more (79 remaining)");
    // Both groups exist in unfilteredGroupKeys so WS_ONE stays collapsed by default.
    expect(html).not.toContain('data-testid="archive-thread-row"');
  });

  test("shell stage no longer mounts useArchivedThreadsQuery so window focus triggers zero archive IPC when Archive Management is closed", async () => {
    const shellStageSource = await Bun.file(
      new URL(
        "../../../ui/features/shell/useAppShellStage.ts",
        import.meta.url,
      ),
    ).text();
    expect(shellStageSource).not.toContain("useArchivedThreadsQuery");
    expect(shellStageSource).toContain("useThreadStructuralProjection");
  });
});
