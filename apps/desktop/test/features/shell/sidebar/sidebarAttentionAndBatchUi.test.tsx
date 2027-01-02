/**
 * Rendering and live controller tests for the sidebar "Pending / Unread" attention filter pill,
 * cross-workspace/collapsed/paginated aggregation, empty state, multi-select row visuals,
 * floating bottom batch bar, Escape shortcut handling, stale-ID convergence, and
 * active-scope BatchThreadDeleteDialog.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  BatchThreadDeletePreview,
  DeleteThreadResult,
  Thread,
  Workspace,
} from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  Children,
  createElement,
  isValidElement,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  BatchThreadDeleteDialog,
  BatchThreadDeleteDialogBody,
} from "@/components/thread-dialogs/BatchThreadDeleteDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  Sidebar,
  SidebarAttentionEmptyState,
  SidebarThreadListHeader,
} from "@/features/shell/sidebar/Sidebar";
import { SidebarBatchActionBar } from "@/features/shell/sidebar/SidebarBatchActionBar";
import { SidebarThreadRow } from "@/features/shell/sidebar/SidebarThreadRow";
import { useSidebarController } from "@/features/shell/sidebar/useSidebarController";
import { WorkspaceSidebarGroup } from "@/features/shell/sidebar/WorkspaceSidebarGroup";
import i18n from "@/i18n";
import { appShortcutRegistry } from "@/lib/shortcuts";
import {
  THREADS_QUERY_KEY,
  useNavigationStore,
  useThreadActivityStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";

type AnyElement = ReactElement<Record<string, unknown>>;

function makeWorkspace(id: string, name: string): Workspace {
  return {
    id,
    name,
    path: `/tmp/${id}`,
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 2000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  };
}

function makeThread(
  id: string,
  workspaceId: string,
  overrides: Partial<Thread> = {},
): Thread {
  return {
    id,
    workspaceId,
    workspace: `/tmp/${workspaceId}`,
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "codex",
      instanceId: "codex",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "codex",
    instanceDisplayName: "Codex",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: `Chat ${id}`,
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
    permissionMode: "read_only",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function createHookContainer(): HTMLElement {
  const ownerDocument = {
    nodeType: 9,
    defaultView: null,
    addEventListener() {},
    removeEventListener() {},
  };
  return {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    textContent: "",
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLElement;
}

function findElementDeep(
  node: ReactNode,
  predicate: (el: AnyElement) => boolean,
): AnyElement | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementDeep(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as AnyElement;
  if (predicate(el)) return el;
  if (isValidElement(el.props.render)) {
    const inRender = findElementDeep(el.props.render, predicate);
    if (inRender) return inRender;
  }
  if (el.props.children !== undefined) {
    for (const child of Children.toArray(el.props.children as ReactNode)) {
      const found = findElementDeep(child, predicate);
      if (found) return found;
    }
  }
  return null;
}

function createSeededQueryClient(
  workspaces: Workspace[],
  threads: Thread[],
): QueryClient {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnMount: false,
        retryOnMount: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  queryClient.setQueryData(WORKSPACES_QUERY_KEY, workspaces);
  queryClient.setQueryData(THREADS_QUERY_KEY, threads);
  return queryClient;
}

async function renderWithProviders(
  locale: "en-US" | "zh-CN",
  node: ReactElement,
  queryClient?: QueryClient,
): Promise<string> {
  await i18n.changeLanguage(locale);
  const content = createElement(TooltipProvider, null, node);
  const wrapped = queryClient
    ? createElement(QueryClientProvider, { client: queryClient }, content)
    : content;
  return renderToStaticMarkup(
    createElement(I18nextProvider, { i18n }, wrapped),
  );
}

function makeMouseEvent(
  modifiers: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {},
): MouseEvent<HTMLButtonElement> {
  return {
    shiftKey: Boolean(modifiers.shiftKey),
    ctrlKey: Boolean(modifiers.ctrlKey),
    metaKey: Boolean(modifiers.metaKey),
    preventDefault() {},
  } as unknown as MouseEvent<HTMLButtonElement>;
}

function makeKeyboardEvent(key: string): KeyboardEvent {
  let prevented = false;
  return {
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    repeat: false,
    get defaultPrevented() {
      return prevented;
    },
    preventDefault() {
      prevented = true;
    },
  } as unknown as KeyboardEvent;
}

let mountedRoots: Root[] = [];
let previousActEnv: unknown;
let previousWindow: unknown;
let hadWindow = false;

function SidebarControllerProbe({
  onResult,
}: {
  onResult: (value: ReturnType<typeof useSidebarController>) => void;
}) {
  onResult(useSidebarController());
  return null;
}

function RenderProbe({ run }: { run: () => void }) {
  run();
  return null;
}

function mountSidebarController(queryClient: QueryClient): {
  current: () => ReturnType<typeof useSidebarController>;
  unmount: () => void;
} {
  let latest: ReturnType<typeof useSidebarController> | null = null;
  const root = createRoot(createHookContainer());
  mountedRoots.push(root);
  act(() => {
    root.render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(SidebarControllerProbe, {
            onResult: (value) => {
              latest = value;
            },
          }),
        ),
      ),
    );
  });
  return {
    current: () => {
      if (!latest) throw new Error("useSidebarController did not mount");
      return latest;
    },
    unmount: () => {
      act(() => {
        root.unmount();
      });
    },
  };
}

beforeEach(() => {
  const globals = globalThis as Record<string, unknown>;
  previousActEnv = globals.IS_REACT_ACT_ENVIRONMENT;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  hadWindow = "window" in globals;
  previousWindow = globals.window;
  if (!hadWindow) {
    globals.window = {
      event: undefined,
      HTMLIFrameElement: class {},
    };
  }
});

afterEach(async () => {
  for (const root of mountedRoots) {
    act(() => {
      root.unmount();
    });
  }
  mountedRoots = [];
  const globals = globalThis as Record<string, unknown>;
  globals.IS_REACT_ACT_ENVIRONMENT = previousActEnv;
  if (hadWindow) {
    globals.window = previousWindow;
  } else {
    delete globals.window;
  }
  resetTestTransports();
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

describe("Sidebar Pending / Unread filter pill & expanded group rendering", () => {
  test("renders attention filter toggle hiding 0 count when idle and showing live count and empty state bilingually", async () => {
    const ws1 = makeWorkspace("ws-1", "alpha");
    const queryClient = createSeededQueryClient(
      [ws1],
      [makeThread("t-1", "ws-1")],
    );

    const sidebarHtml = await renderWithProviders(
      "en-US",
      createElement(Sidebar),
      queryClient,
    );
    expect(sidebarHtml).toContain('data-testid="sidebar-attention-filter"');
    expect(sidebarHtml).toContain("Pending / Unread");
    expect(sidebarHtml).toContain('aria-pressed="false"');
    expect(sidebarHtml).not.toContain(
      'data-testid="sidebar-attention-filter-count"',
    );

    const activeEnHeader = await renderWithProviders(
      "en-US",
      createElement(SidebarThreadListHeader, {
        searchDialogOpen: false,
        searchShortcut: "Ctrl+K",
        isMac: false,
        attentionOnly: true,
        attentionCount: 4,
        onOpenSearch: () => {},
        onToggleAttentionOnly: () => {},
      }),
    );
    expect(activeEnHeader).toContain('aria-pressed="true"');
    expect(activeEnHeader).toContain(
      'data-testid="sidebar-attention-filter-count"',
    );
    expect(activeEnHeader).toContain(">4<");

    const activeZhHeader = await renderWithProviders(
      "zh-CN",
      createElement(SidebarThreadListHeader, {
        searchDialogOpen: false,
        searchShortcut: "Ctrl+K",
        isMac: false,
        attentionOnly: true,
        attentionCount: 4,
        onOpenSearch: () => {},
        onToggleAttentionOnly: () => {},
      }),
    );
    expect(activeZhHeader).toContain("待处理/未读");
    expect(activeZhHeader).toContain(">4<");

    const emptyEnHtml = await renderWithProviders(
      "en-US",
      createElement(SidebarAttentionEmptyState, { onReset: () => {} }),
    );
    expect(emptyEnHtml).toContain('data-testid="sidebar-attention-empty"');
    expect(emptyEnHtml).toContain("No pending or unread chats");
    expect(emptyEnHtml).toContain("Show all chats");

    const emptyZhHtml = await renderWithProviders(
      "zh-CN",
      createElement(SidebarAttentionEmptyState, { onReset: () => {} }),
    );
    expect(emptyZhHtml).toContain("暂无待处理或未读对话");
    expect(emptyZhHtml).toContain("显示全部对话");
  });

  test("WorkspaceSidebarGroup bypasses default 10-thread pagination cap when showAllThreads is enabled", async () => {
    const ws = makeWorkspace("ws-1", "alpha");
    const threads = Array.from({ length: 13 }, (_, idx) =>
      makeThread(`t-${idx}`, "ws-1", {
        title: `Thread #${idx}`,
        updatedAt: 5000 - idx,
      }),
    );

    const paginatedHtml = await renderWithProviders(
      "en-US",
      createElement(WorkspaceSidebarGroup, {
        workspace: ws,
        threads,
        activeThreadId: null,
        isSelectedWorkspace: false,
        isCollapsed: false,
        locale: "en-US",
        hostActionsAvailable: true,
        onToggleCollapse: () => {},
        onSelectThread: () => {},
        onQuickNewThread: () => {},
        onRelocate: () => {},
        onRequestRemove: () => {},
        onRenameThread: async () => true,
        onTogglePinThread: async () => {},
        onArchiveThread: async () => {},
        onRequestDeleteThread: () => {},
      }),
    );
    expect(paginatedHtml).toContain("Thread #9");
    expect(paginatedHtml).not.toContain("Thread #12");
    expect(paginatedHtml).toContain("Show more (3 remaining)");

    const showAllHtml = await renderWithProviders(
      "en-US",
      createElement(WorkspaceSidebarGroup, {
        workspace: ws,
        threads,
        activeThreadId: null,
        isSelectedWorkspace: false,
        isCollapsed: false,
        showAllThreads: true,
        locale: "en-US",
        hostActionsAvailable: true,
        onToggleCollapse: () => {},
        onSelectThread: () => {},
        onQuickNewThread: () => {},
        onRelocate: () => {},
        onRequestRemove: () => {},
        onRenameThread: async () => true,
        onTogglePinThread: async () => {},
        onArchiveThread: async () => {},
        onRequestDeleteThread: () => {},
      }),
    );
    expect(showAllHtml).toContain("Thread #12");
    expect(showAllHtml).not.toContain("Show more");
  });
});

describe("SidebarThreadRow multi-select presentation and SidebarBatchActionBar", () => {
  test("highlights multi-selected rows with semantic primary-surface tokens and aria-pressed", async () => {
    const thread = makeThread("t-sel", "ws-1", { title: "Selected chat" });
    const html = await renderWithProviders(
      "en-US",
      createElement(SidebarThreadRow, {
        thread,
        isSelected: false,
        isMultiSelected: true,
        isMultiSelectMode: true,
        locale: "en-US",
        nowMs: 3000,
        onSelect: () => {},
        onRename: async () => true,
        onTogglePin: async () => {},
        onArchive: async () => {},
        onRequestDelete: () => {},
      }),
    );
    expect(html).toContain('data-multi-selected="true"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).not.toContain("aria-selected=");
    expect(html).toContain("bg-primary-surface");
    expect(html).not.toContain('data-testid="sidebar-thread-hover-archive"');

    const unselectedInMultiModeHtml = await renderWithProviders(
      "en-US",
      createElement(SidebarThreadRow, {
        thread,
        isSelected: false,
        isMultiSelected: false,
        isMultiSelectMode: true,
        locale: "en-US",
        nowMs: 3000,
        onSelect: () => {},
        onRename: async () => true,
        onTogglePin: async () => {},
        onArchive: async () => {},
        onRequestDelete: () => {},
      }),
    );
    expect(unselectedInMultiModeHtml).toContain('aria-pressed="false"');

    const normalModeHtml = await renderWithProviders(
      "en-US",
      createElement(SidebarThreadRow, {
        thread,
        isSelected: true,
        isMultiSelected: false,
        isMultiSelectMode: false,
        locale: "en-US",
        nowMs: 3000,
        onSelect: () => {},
        onRename: async () => true,
        onTogglePin: async () => {},
        onArchive: async () => {},
        onRequestDelete: () => {},
      }),
    );
    expect(normalModeHtml).not.toContain("aria-pressed=");
    expect(normalModeHtml).not.toContain("aria-selected=");
  });

  test("renders floating batch action bar with bilingual copy, dynamic Pin/Unpin, disabled guards, and callbacks", async () => {
    const hiddenHtml = await renderWithProviders(
      "en-US",
      createElement(SidebarBatchActionBar, {
        selectedCount: 0,
        archivableCount: 0,
        allPinned: false,
        unreadCount: 0,
        busyAction: null,
        isMac: false,
        onArchive: () => {},
        onTogglePin: () => {},
        onMarkRead: () => {},
        onDelete: () => {},
        onClear: () => {},
      }),
    );
    expect(hiddenHtml).toBe("");

    const activeEnHtml = await renderWithProviders(
      "en-US",
      createElement(SidebarBatchActionBar, {
        selectedCount: 3,
        archivableCount: 2,
        allPinned: false,
        unreadCount: 1,
        busyAction: null,
        isMac: false,
        onArchive: () => {},
        onTogglePin: () => {},
        onMarkRead: () => {},
        onDelete: () => {},
        onClear: () => {},
      }),
    );
    expect(activeEnHtml).toContain('data-testid="sidebar-batch-bar"');
    expect(activeEnHtml).toContain("bg-popover");
    expect(activeEnHtml).toContain("shadow-md");
    expect(activeEnHtml).toContain("3 selected");
    expect(activeEnHtml).toContain('aria-label="Archive"');
    expect(activeEnHtml).toContain('aria-label="Pin"');
    expect(activeEnHtml).toContain('aria-label="Mark as read"');
    expect(activeEnHtml).toContain('aria-label="Delete"');

    const guardedZhHtml = await renderWithProviders(
      "zh-CN",
      createElement(SidebarBatchActionBar, {
        selectedCount: 2,
        archivableCount: 0,
        allPinned: true,
        unreadCount: 0,
        busyAction: null,
        isMac: false,
        onArchive: () => {},
        onTogglePin: () => {},
        onMarkRead: () => {},
        onDelete: () => {},
        onClear: () => {},
      }),
    );
    expect(guardedZhHtml).toContain("已选 2 项");
    expect(guardedZhHtml).toContain('aria-label="取消置顶"');
    expect(guardedZhHtml).toContain("运行中对话暂不可归档");
    expect(guardedZhHtml).toContain("所选对话均已读");

    await i18n.changeLanguage("en-US");
    const fired: string[] = [];
    let tree: ReactNode = null;
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          TooltipProvider,
          null,
          createElement(RenderProbe, {
            run: () => {
              tree = SidebarBatchActionBar({
                selectedCount: 2,
                archivableCount: 2,
                allPinned: false,
                unreadCount: 1,
                busyAction: null,
                isMac: false,
                onArchive: () => fired.push("archive"),
                onTogglePin: () => fired.push("pin"),
                onMarkRead: () => fired.push("mark-read"),
                onDelete: () => fired.push("delete"),
                onClear: () => fired.push("clear"),
              });
            },
          }),
        ),
      ),
    );

    const clearBtn = findElementDeep(
      tree,
      (el) => el.props["data-testid"] === "sidebar-batch-clear",
    );
    expect(clearBtn).not.toBeNull();
    (clearBtn?.props.onClick as (() => void) | undefined)?.();

    for (const [testId, expected] of [
      ["sidebar-batch-archive", "archive"],
      ["sidebar-batch-pin", "pin"],
      ["sidebar-batch-mark-read", "mark-read"],
      ["sidebar-batch-delete", "delete"],
    ] as const) {
      const actionNode = findElementDeep(
        tree,
        (el) => el.props.testId === testId,
      );
      expect(actionNode).not.toBeNull();
      (actionNode?.props.onClick as (() => void) | undefined)?.();
      expect(fired[fired.length - 1]).toBe(expected);
    }
    expect(fired).toEqual(["clear", "archive", "pin", "mark-read", "delete"]);
  });
});

describe("BatchThreadDeleteDialog active scope", () => {
  test("renders active-scope copy and live-work warnings while keeping default archived scope unchanged", async () => {
    const preview: BatchThreadDeletePreview = {
      threadCount: 2,
      totalLocalTurnCount: 5,
      nativeSessionCount: 1,
      activeTurnCount: 1,
      pendingInteractionCount: 2,
    };

    const activeBodyEn = await renderWithProviders(
      "en-US",
      createElement(BatchThreadDeleteDialogBody, {
        target: { title: "2 selected chats", threadIds: ["t-1", "t-2"] },
        scope: "active",
        preview,
        loadingPreview: false,
        previewError: null,
      }),
    );
    expect(activeBodyEn).toContain("2 selected chats");
    expect(activeBodyEn).toContain("2 chats · 5 replies");
    expect(activeBodyEn).toContain(
      'data-testid="batch-delete-live-work-warning"',
    );
    expect(activeBodyEn).toContain(
      "Includes 1 active task that will be stopped before deletion.",
    );
    expect(activeBodyEn).toContain(
      "2 pending approval or question requests will also be closed.",
    );

    const activeBodyZh = await renderWithProviders(
      "zh-CN",
      createElement(BatchThreadDeleteDialogBody, {
        target: { title: "已选择的 2 个对话", threadIds: ["t-1", "t-2"] },
        scope: "active",
        preview,
        loadingPreview: false,
        previewError: null,
      }),
    );
    expect(activeBodyZh).toContain("共 2 个对话 · 5 条回复");
    expect(activeBodyZh).toContain("包含 1 个正在运行的任务");
    expect(activeBodyZh).not.toContain("归档对话");

    const archivedBodyEn = await renderWithProviders(
      "en-US",
      createElement(BatchThreadDeleteDialogBody, {
        target: { title: "All archived", threadIds: ["t-1", "t-2"] },
        preview: { ...preview, activeTurnCount: 0, pendingInteractionCount: 0 },
        loadingPreview: false,
        previewError: null,
      }),
    );
    expect(archivedBodyEn).toContain("2 archived chats · 5 replies");
    expect(archivedBodyEn).not.toContain(
      'data-testid="batch-delete-live-work-warning"',
    );

    // Inspect ConfirmDialog props passed by BatchThreadDeleteDialog for both scopes.
    let activeDialogTree: ReactNode = null;
    await i18n.changeLanguage("en-US");
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(RenderProbe, {
          run: () => {
            activeDialogTree = BatchThreadDeleteDialog({
              target: { title: "2 selected chats", threadIds: ["t-1", "t-2"] },
              scope: "active",
              onInspectImpact: async () => preview,
              onConfirmDelete: async () => true,
              onClose: () => {},
            });
          },
        }),
      ),
    );
    const activeConfirm = findElementDeep(
      activeDialogTree,
      (el) => typeof el.props.title === "string",
    );
    expect(activeConfirm?.props.title).toBe(
      "Permanently delete selected chats?",
    );
  });
});

describe("useSidebarController end-to-end attention filter, selection, Escape, and batch actions", () => {
  test("aggregates attention threads across collapsed & paginated workspaces, handles Shift/Mod/Escape, prunes stale IDs, and runs batch actions", async () => {
    const toastCapture = createToastCapture();
    const pinnedCalls: Array<{ threadId: string; pinned: boolean }> = [];
    const archivedCalls: string[] = [];
    const deletedCalls: string[] = [];

    const ws1 = makeWorkspace("ws-1", "alpha");
    const ws2 = makeWorkspace("ws-2", "beta");
    const filler = Array.from({ length: 11 }, (_, idx) =>
      makeThread(`t-fill-${idx}`, "ws-1", { updatedAt: 9000 - idx }),
    );
    const tTailUnread = makeThread("t-tail-unread", "ws-1", {
      updatedAt: 500,
    });
    const tRunning = makeThread("t-running", "ws-1", { updatedAt: 400 });
    const tBetaApproval = makeThread("t-beta-approval", "ws-2", {
      updatedAt: 300,
    });
    const tBetaIdle = makeThread("t-beta-idle", "ws-2", { updatedAt: 200 });
    let currentThreads = [
      ...filler,
      tTailUnread,
      tRunning,
      tBetaApproval,
      tBetaIdle,
    ];

    installTestTransports({
      agent: {
        listWorkspaces: async () => [ws1, ws2],
        listThreads: async () => currentThreads,
        listProviders: async () => [],
        setThreadPinned: async (params) => {
          pinnedCalls.push(params);
          return makeThread(params.threadId, "ws-1", {
            pinnedAt: params.pinned ? 9999 : null,
          });
        },
        archiveThread: async (threadId) => {
          archivedCalls.push(threadId);
          return makeThread(threadId, "ws-1", { archivedAt: 9999 });
        },
        deleteThread: async (threadId): Promise<DeleteThreadResult> => {
          deletedCalls.push(threadId);
          return {
            threadId,
            stoppedActiveTurn: false,
            closedPendingInteractions: 0,
            reclaimedPages: 1,
            worktreeRemoval: null,
          };
        },
      },
    });

    useThreadActivityStore.setState({
      runningThreadIds: { "t-running": true },
      pendingApprovalThreadIds: { "t-beta-approval": true },
      unreadOutcomeByThreadId: { "t-tail-unread": "completed" },
      unreadOrder: ["t-tail-unread"],
    });
    useNavigationStore.setState({
      activeView: "home",
      activeWorkspaceId: "ws-1",
      activeThreadId: "t-fill-0",
    });

    const queryClient = createSeededQueryClient([ws1, ws2], currentThreads);
    const controller = mountSidebarController(queryClient);

    try {
      expect(controller.current().attentionCount).toBe(3);

      // Collapse ws-2, then enable Pending / Unread filter -> aggregates both ws-1 tail unread/running and collapsed ws-2 approval.
      act(() => {
        controller.current().toggleWorkspaceCollapsed("ws-2");
        controller.current().toggleAttentionOnly();
      });
      expect(controller.current().attentionOnly).toBe(true);
      expect(
        controller.current().displayedGroups.map((group) => ({
          ws: group.workspace.id,
          ids: group.threads.map((thread) => thread.id),
        })),
      ).toEqual([
        { ws: "ws-1", ids: ["t-running", "t-tail-unread"] },
        { ws: "ws-2", ids: ["t-beta-approval"] },
      ]);

      // Mod+Click t-running, then Shift+Click t-beta-approval selects all 3 across workspaces.
      act(() => {
        controller
          .current()
          .handleSelectThread(
            "t-running",
            "ws-1",
            makeMouseEvent({ ctrlKey: true }),
          );
      });
      expect([...controller.current().multiSelectedThreadIds]).toEqual([
        "t-running",
      ]);

      act(() => {
        controller
          .current()
          .handleSelectThread(
            "t-beta-approval",
            "ws-2",
            makeMouseEvent({ shiftKey: true }),
          );
      });
      expect([...controller.current().multiSelectedThreadIds]).toEqual([
        "t-running",
        "t-tail-unread",
        "t-beta-approval",
      ]);
      expect(
        controller.current().batchSummary.archivableThreads.map((t) => t.id),
      ).toEqual(["t-tail-unread"]);
      expect(controller.current().batchSummary.unreadThreadIds).toEqual([
        "t-tail-unread",
      ]);

      // Escape while a modal is open must NOT clear sidebar selection.
      const blockedEsc: { value: string | null } = { value: null };
      act(() => {
        blockedEsc.value = appShortcutRegistry.dispatch(
          makeKeyboardEvent("Escape"),
          {
            platform: "windows",
            modalOpen: true,
          },
        );
      });
      expect(blockedEsc.value).toBeNull();
      expect(controller.current().batchSummary.count).toBe(3);

      // Escape when no modal is open clears selection cleanly.
      const handledEsc: { value: string | null } = { value: null };
      act(() => {
        handledEsc.value = appShortcutRegistry.dispatch(
          makeKeyboardEvent("Escape"),
          {
            platform: "windows",
            modalOpen: false,
          },
        );
      });
      expect(handledEsc.value).toBe("close-view");
      expect(controller.current().batchSummary.count).toBe(0);

      // Re-select t-tail-unread and execute batch Mark read -> clears unread and exits filter view.
      act(() => {
        controller
          .current()
          .handleSelectThread(
            "t-tail-unread",
            "ws-1",
            makeMouseEvent({ ctrlKey: true }),
          );
      });
      act(() => {
        controller.current().handleBatchMarkRead();
      });
      expect(
        useThreadActivityStore.getState().unreadOutcomeByThreadId[
          "t-tail-unread"
        ],
      ).toBeUndefined();
      expect(controller.current().batchSummary.count).toBe(0);
      expect(controller.current().attentionCount).toBe(2);

      // Exit attention filter, select two threads, switch workspace -> selection auto-clears.
      act(() => {
        controller.current().clearAttentionOnly();
      });
      act(() => {
        controller
          .current()
          .handleSelectThread(
            "t-fill-0",
            "ws-1",
            makeMouseEvent({ ctrlKey: true }),
          );
        controller
          .current()
          .handleSelectThread(
            "t-fill-1",
            "ws-1",
            makeMouseEvent({ ctrlKey: true }),
          );
      });
      expect(controller.current().batchSummary.count).toBe(2);

      act(() => {
        useNavigationStore.getState().selectWorkspace("ws-2");
      });
      expect(controller.current().batchSummary.count).toBe(0);

      // Select t-fill-0 & t-fill-1, delete t-fill-1 from query cache -> auto-prunes stale ID cleanly.
      act(() => {
        controller
          .current()
          .handleSelectThread(
            "t-fill-0",
            "ws-1",
            makeMouseEvent({ ctrlKey: true }),
          );
        controller
          .current()
          .handleSelectThread(
            "t-fill-1",
            "ws-1",
            makeMouseEvent({ ctrlKey: true }),
          );
      });
      await act(async () => {
        currentThreads = currentThreads.filter(
          (thread) => thread.id !== "t-fill-1",
        );
        queryClient.setQueryData(THREADS_QUERY_KEY, currentThreads);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect([...controller.current().multiSelectedThreadIds]).toEqual([
        "t-fill-0",
      ]);

      // Batch Pin, Batch Archive, and Batch Delete (staged target + confirmed delete).
      await act(async () => {
        await controller.current().handleBatchTogglePin();
      });
      expect(pinnedCalls).toEqual([{ threadId: "t-fill-0", pinned: true }]);

      act(() => {
        controller
          .current()
          .handleSelectThread(
            "t-fill-0",
            "ws-1",
            makeMouseEvent({ ctrlKey: true }),
          );
      });
      await act(async () => {
        await controller.current().handleBatchArchive();
      });
      expect(archivedCalls).toEqual(["t-fill-0"]);

      act(() => {
        controller
          .current()
          .handleSelectThread(
            "t-fill-2",
            "ws-1",
            makeMouseEvent({ ctrlKey: true }),
          );
      });
      act(() => {
        controller.current().handleRequestBatchDelete();
      });
      expect(controller.current().pendingBatchDelete?.threadIds).toEqual([
        "t-fill-2",
      ]);
      await act(async () => {
        const ok = await controller
          .current()
          .handleConfirmBatchDelete(["t-fill-2"]);
        expect(ok).toBe(true);
      });
      expect(deletedCalls).toEqual(["t-fill-2"]);
      expect(controller.current().batchSummary.count).toBe(0);
    } finally {
      toastCapture.dispose();
    }
  });
});
