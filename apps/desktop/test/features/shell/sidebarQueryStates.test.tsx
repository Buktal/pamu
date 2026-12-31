/**
 * Behavior and rendering tests for sidebar workspace/thread query loading, error, and retry states.
 * Verifies hook error/refetch exposure, startup skeleton without empty flash, destructive retry alerts,
 * inline thread-error recovery above cached workspaces, and guarded empty-state rendering.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { Thread, Workspace } from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Children,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Sidebar } from "@/features/shell/sidebar/Sidebar";
import { SidebarQueryErrorAlert } from "@/features/shell/sidebar/SidebarQueryStates";
import i18n from "@/i18n";
import {
  THREADS_QUERY_KEY,
  useThreadsQuery,
  useWorkspacesQuery,
  WORKSPACES_QUERY_KEY,
} from "@/state";

type AnyElement = ReactElement<Record<string, unknown>>;

const WS_ONE: Workspace = {
  id: "ws-1",
  path: "/tmp/pamu-project",
  name: "pamu-project",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 2000,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
  autoRunWorktreeSetup: false,
};

const THREAD_ONE: Thread = {
  id: "thread-1",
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
  title: "Fix sidebar loading state",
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
  createdAt: 1000,
  updatedAt: 2000,
};

// Recursively locates a React element matching a predicate.
function findElement(
  node: ReactNode,
  predicate: (el: AnyElement) => boolean,
): AnyElement | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as AnyElement;
  if (predicate(el)) return el;
  if (el.props.children !== undefined) {
    for (const child of Children.toArray(el.props.children as ReactNode)) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
  }
  return null;
}

// Module-level SSR probe executing a hook/render callback under React's dispatcher.
function RenderProbe({ run }: { run: () => void }) {
  run();
  return null;
}

// Creates a QueryClient seeded with deterministic query states for static rendering tests.
function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnMount: false,
        retryOnMount: false,
      },
    },
  });
}

// Seeds a query entry in the QueryClient cache with explicit status, data, error, or fetchStatus.
function seedQueryState<T>(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  state: {
    status: "pending" | "success" | "error";
    data?: T;
    error?: Error | null;
    fetchStatus?: "fetching" | "idle";
  },
): void {
  const query = queryClient.getQueryCache().build(queryClient, {
    queryKey,
  });
  query.setState({
    status: state.status,
    data: state.data,
    error: state.error ?? null,
    fetchStatus:
      state.fetchStatus ?? (state.status === "pending" ? "fetching" : "idle"),
  });
}

// Renders Sidebar to static HTML in the requested locale with a provided QueryClient.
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

// Captures the Sidebar element tree under React's SSR hook dispatcher to invoke interactive props.
async function captureSidebarTree(
  locale: "en-US" | "zh-CN",
  queryClient: QueryClient,
): Promise<ReactNode> {
  await i18n.changeLanguage(locale);
  let captured: ReactNode = null;
  renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          TooltipProvider,
          null,
          createElement(RenderProbe, {
            run: () => {
              captured = Sidebar({});
            },
          }),
        ),
      ),
    ),
  );
  return captured;
}

afterEach(async () => {
  resetTestTransports();
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

describe("useWorkspacesQuery and useThreadsQuery error/refetch exposure", () => {
  test("returns isError, error, and refetch alongside existing data and isLoading fields", async () => {
    let listWorkspacesCalls = 0;
    let listThreadsCalls = 0;
    installTestTransports({
      agent: {
        listWorkspaces: async () => {
          listWorkspacesCalls += 1;
          return [WS_ONE];
        },
        listThreads: async () => {
          listThreadsCalls += 1;
          return [THREAD_ONE];
        },
      },
    });

    const queryClient = createTestQueryClient();
    const workspacesError = new Error("workspaces disk read failed");
    const threadsError = new Error("threads disk read failed");
    seedQueryState<Workspace[]>(queryClient, WORKSPACES_QUERY_KEY, {
      status: "error",
      error: workspacesError,
      fetchStatus: "idle",
    });
    seedQueryState<Thread[]>(queryClient, THREADS_QUERY_KEY, {
      status: "error",
      error: threadsError,
      fetchStatus: "idle",
    });

    let workspacesResult: ReturnType<typeof useWorkspacesQuery> | null = null;
    let threadsResult: ReturnType<typeof useThreadsQuery> | null = null;

    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(RenderProbe, {
          run: () => {
            workspacesResult = useWorkspacesQuery();
            threadsResult = useThreadsQuery();
          },
        }),
      ),
    );

    expect(workspacesResult).not.toBeNull();
    expect(threadsResult).not.toBeNull();
    if (!workspacesResult || !threadsResult) return;

    const wsRes = workspacesResult as ReturnType<typeof useWorkspacesQuery>;
    const thRes = threadsResult as ReturnType<typeof useThreadsQuery>;

    expect(wsRes.workspaces).toEqual([]);
    expect(wsRes.isLoading).toBe(false);
    expect(wsRes.isError).toBe(true);
    expect(wsRes.error).toBe(workspacesError);
    expect(typeof wsRes.refetch).toBe("function");

    expect(thRes.threads).toEqual([]);
    expect(thRes.isLoading).toBe(false);
    expect(thRes.isError).toBe(true);
    expect(thRes.error).toBe(threadsError);
    expect(typeof thRes.refetch).toBe("function");

    const refetchedWorkspaces = await wsRes.refetch();
    const refetchedThreads = await thRes.refetch();

    expect(listWorkspacesCalls).toBe(1);
    expect(listThreadsCalls).toBe(1);
    expect(refetchedWorkspaces.data).toEqual([WS_ONE]);
    expect(refetchedThreads.data).toEqual([THREAD_ONE]);
  });
});

describe("Sidebar loading, error, retry, and empty states", () => {
  test("displays SidebarLoadingSkeleton and hides empty state while initial queries are pending", async () => {
    const queryClient = createTestQueryClient();
    seedQueryState<Workspace[]>(queryClient, WORKSPACES_QUERY_KEY, {
      status: "pending",
      fetchStatus: "fetching",
    });
    seedQueryState<Thread[]>(queryClient, THREADS_QUERY_KEY, {
      status: "pending",
      fetchStatus: "fetching",
    });

    const html = await renderSidebarHtml("en-US", queryClient);
    expect(html).toContain('data-testid="sidebar-loading-skeleton"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("animate-pulse motion-reduce:animate-none");
    expect(html).toContain("Loading workspaces…");
    expect(html).not.toContain("No workspaces yet");
  });

  test("continues displaying SidebarLoadingSkeleton when workspaces resolved empty while threads are still loading", async () => {
    const queryClient = createTestQueryClient();
    seedQueryState<Workspace[]>(queryClient, WORKSPACES_QUERY_KEY, {
      status: "success",
      data: [],
    });
    seedQueryState<Thread[]>(queryClient, THREADS_QUERY_KEY, {
      status: "pending",
      fetchStatus: "fetching",
    });

    const html = await renderSidebarHtml("en-US", queryClient);
    expect(html).toContain('data-testid="sidebar-loading-skeleton"');
    expect(html).not.toContain("No workspaces yet");
  });

  test("renders compact destructive StatusAlert with working Retry button when listWorkspaces fails", async () => {
    let listWorkspacesCalls = 0;
    installTestTransports({
      agent: {
        listWorkspaces: async () => {
          listWorkspacesCalls += 1;
          return [WS_ONE];
        },
      },
    });

    const queryClient = createTestQueryClient();
    seedQueryState<Workspace[]>(queryClient, WORKSPACES_QUERY_KEY, {
      status: "error",
      error: new Error("storage read failed"),
      fetchStatus: "idle",
    });
    seedQueryState<Thread[]>(queryClient, THREADS_QUERY_KEY, {
      status: "success",
      data: [],
    });

    const htmlEn = await renderSidebarHtml("en-US", queryClient);
    expect(htmlEn).toContain('data-testid="sidebar-workspaces-error"');
    expect(htmlEn).toContain('role="alert"');
    expect(htmlEn).toContain("Could not load workspaces. Please retry.");
    expect(htmlEn).toContain('data-testid="sidebar-workspaces-error-retry"');
    expect(htmlEn).toContain(">Retry<");
    expect(htmlEn).not.toContain("No workspaces yet");

    const htmlZh = await renderSidebarHtml("zh-CN", queryClient);
    expect(htmlZh).toContain("无法加载工作区，请重试。");
    expect(htmlZh).toContain(">重试<");
    expect(htmlZh).not.toContain("暂无工作区");

    const tree = await captureSidebarTree("en-US", queryClient);
    const scrollBody = findElement(
      tree,
      (el) => typeof el.props.onRetryWorkspaces === "function",
    );
    expect(scrollBody).not.toBeNull();
    let alertTree: ReactNode = null;
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(RenderProbe, {
          run: () => {
            alertTree = SidebarQueryErrorAlert({
              testId: "sidebar-workspaces-error",
              description: "Could not load workspaces. Please retry.",
              onRetry: scrollBody?.props.onRetryWorkspaces as () => void,
            });
          },
        }),
      ),
    );
    const alertEl = findElement(
      alertTree,
      (el) => el.props["data-testid"] === "sidebar-workspaces-error",
    );
    const retryAction = alertEl?.props.action as AnyElement | undefined;
    expect(retryAction?.props["data-testid"]).toBe(
      "sidebar-workspaces-error-retry",
    );
    const onClick = retryAction?.props.onClick as (() => void) | undefined;
    expect(typeof onClick).toBe("function");
    onClick?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(listWorkspacesCalls).toBe(1);
  });

  test("renders inline destructive StatusAlert with Retry above SidebarWorkspaceList when listThreads fails", async () => {
    let listThreadsCalls = 0;
    installTestTransports({
      agent: {
        listThreads: async () => {
          listThreadsCalls += 1;
          return [THREAD_ONE];
        },
      },
    });

    const queryClient = createTestQueryClient();
    seedQueryState<Workspace[]>(queryClient, WORKSPACES_QUERY_KEY, {
      status: "success",
      data: [WS_ONE],
    });
    seedQueryState<Thread[]>(queryClient, THREADS_QUERY_KEY, {
      status: "error",
      error: new Error("threads read failed"),
      fetchStatus: "idle",
    });

    const htmlEn = await renderSidebarHtml("en-US", queryClient);
    expect(htmlEn).toContain('data-testid="sidebar-threads-error"');
    expect(htmlEn).toContain('role="alert"');
    expect(htmlEn).toContain("Could not load chats. Please retry.");
    expect(htmlEn).toContain('data-testid="sidebar-threads-error-retry"');
    expect(htmlEn).toContain(">Retry<");
    expect(htmlEn).toContain("pamu-project");
    expect(htmlEn.indexOf('data-testid="sidebar-threads-error"')).toBeLessThan(
      htmlEn.indexOf("pamu-project"),
    );

    const htmlZh = await renderSidebarHtml("zh-CN", queryClient);
    expect(htmlZh).toContain("无法加载对话列表，请重试。");
    expect(htmlZh).toContain(">重试<");
    expect(htmlZh).toContain("pamu-project");

    const tree = await captureSidebarTree("en-US", queryClient);
    const scrollBody = findElement(
      tree,
      (el) => typeof el.props.onRetryThreads === "function",
    );
    expect(scrollBody).not.toBeNull();
    let alertTree: ReactNode = null;
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(RenderProbe, {
          run: () => {
            alertTree = SidebarQueryErrorAlert({
              testId: "sidebar-threads-error",
              description: "Could not load chats. Please retry.",
              onRetry: scrollBody?.props.onRetryThreads as () => void,
            });
          },
        }),
      ),
    );
    const alertEl = findElement(
      alertTree,
      (el) => el.props["data-testid"] === "sidebar-threads-error",
    );
    const retryAction = alertEl?.props.action as AnyElement | undefined;
    expect(retryAction?.props["data-testid"]).toBe(
      "sidebar-threads-error-retry",
    );
    const onClick = retryAction?.props.onClick as (() => void) | undefined;
    expect(typeof onClick).toBe("function");
    onClick?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(listThreadsCalls).toBe(1);
  });

  test("keeps cached workspaces visible during background refetches without replacing them with a skeleton", async () => {
    const queryClient = createTestQueryClient();
    seedQueryState<Workspace[]>(queryClient, WORKSPACES_QUERY_KEY, {
      status: "success",
      data: [WS_ONE],
      fetchStatus: "fetching",
    });
    seedQueryState<Thread[]>(queryClient, THREADS_QUERY_KEY, {
      status: "success",
      data: [THREAD_ONE],
      fetchStatus: "fetching",
    });

    const html = await renderSidebarHtml("en-US", queryClient);
    expect(html).toContain("pamu-project");
    expect(html).toContain("Fix sidebar loading state");
    expect(html).not.toContain('data-testid="sidebar-loading-skeleton"');
    expect(html).not.toContain("No workspaces yet");
  });

  test("renders SidebarEmptyWorkspaces only when both queries succeed with zero workspaces", async () => {
    const queryClient = createTestQueryClient();
    seedQueryState<Workspace[]>(queryClient, WORKSPACES_QUERY_KEY, {
      status: "success",
      data: [],
    });
    seedQueryState<Thread[]>(queryClient, THREADS_QUERY_KEY, {
      status: "success",
      data: [],
    });

    const htmlEn = await renderSidebarHtml("en-US", queryClient);
    expect(htmlEn).toContain("No workspaces yet");
    expect(htmlEn).not.toContain('data-testid="sidebar-loading-skeleton"');
    expect(htmlEn).not.toContain('data-testid="sidebar-workspaces-error"');

    const htmlZh = await renderSidebarHtml("zh-CN", queryClient);
    expect(htmlZh).toContain("暂无工作区");
  });
});
