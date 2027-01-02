/**
 * Behavior tests for native thread forking UI seams:
 * sidebar and turn-tail capability/instance gating, `executeForkThread` cache/navigation/error
 * coordination, synthetic fork-notice timeline projection, `ForkNoticeDivider` provenance and
 * parent-jump behavior, and `AssistantMessageRow` hover fork bar rendering.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ForkThreadRequest,
  ForkThreadResult,
  ProviderCapabilities,
  Thread,
  Turn,
  Workspace,
} from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createToastCapture } from "#test/support/toastCapture";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import { getDefaultProviderCapabilities } from "@/features/providers";
import {
  evaluateSidebarThreadForkAvailability,
  evaluateTurnForkAvailability,
  executeForkThread,
  ForkDestinationMenuItems,
  ForkNoticeDivider,
  type ForkNoticeTurnItem,
  isEarlierTurnInBinding,
  type ThreadForkContext,
} from "@/features/threads/fork";
import { buildTimelineRows } from "@/features/threads/timeline/timelineModel";
import { AssistantMessageRow } from "@/features/threads/turn/TurnMessageRows";
import { THREADS_QUERY_KEY } from "@/features/workspace";
import i18n from "@/i18n";
import { appToast, useNavigationStore, useWorkbenchSyncStore } from "@/state";

// Builds a minimal Workspace fixture for fork availability tests.
function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-1",
    name: "pamu",
    path: "/repo/pamu",
    isGitRepo: true,
    available: true,
    gitBranch: "main",
    lastOpenedAt: 2000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
    ...overrides,
  };
}

// Builds a minimal Thread fixture with session binding & fork fields.
function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "th-parent",
    workspaceId: "ws-1",
    workspace: "/repo/pamu",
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
    title: "Refactor runtime",
    isTitleLocked: false,
    nativeSessionId: "sess-parent-1",
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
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
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

// Builds a minimal Turn fixture for timeline and fork-availability assertions.
function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn-1",
    kind: "standard",
    ordinal: 1,
    instanceId: "claude-default",
    provider: "claude",
    modelId: null,
    prompt: "Design fork engine",
    response: "Fork plan ready.",
    status: "completed",
    permissionMode: "ask",
    attachments: [],
    references: [],
    error: null,
    items: [
      {
        kind: "assistant_text",
        id: "txt-1",
        text: "Fork plan ready.",
        createdAt: 1500,
      },
    ],
    failure: null,
    checkpoint: null,
    startedAt: 1000,
    completedAt: 2000,
    skills: [],
    ...overrides,
  };
}

// Renders a React element inside I18nextProvider and TooltipProvider in the requested locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: React.ReactElement,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(TooltipProvider, null, node),
    ),
  );
}

afterEach(async () => {
  resetTestTransports();
  useNavigationStore.setState(useNavigationStore.getInitialState(), true);
  appToast.dismissAll();
  await i18n.changeLanguage("zh-CN");
});

describe("fork availability gating", () => {
  test("gates sidebar thread fork on native session, deleted instance, and ACP live capability", () => {
    const workspace = makeWorkspace();
    const instances = new Set(["claude-default", "acp-1"]);

    expect(
      evaluateSidebarThreadForkAvailability({
        thread: makeThread(),
        workspace,
        availableInstanceIds: instances,
      }),
    ).toEqual({
      allowed: true,
      disabledReasonKey: null,
      requiresTurnFork: false,
    });

    expect(
      evaluateSidebarThreadForkAvailability({
        thread: makeThread({ nativeSessionId: null }),
        workspace,
        availableInstanceIds: instances,
      }).disabledReasonKey,
    ).toBe("thread.forkDisabledNoNativeSession");

    expect(
      evaluateSidebarThreadForkAvailability({
        thread: makeThread({ instanceDeleted: true }),
        workspace,
        availableInstanceIds: instances,
      }).disabledReasonKey,
    ).toBe("thread.forkDisabledInstanceDeleted");

    // Cold ACP thread without live snapshot allows attempting the live `initialize` fork probe.
    const acpThread = makeThread({
      provider: {
        provider: "acp",
        instanceId: "acp-1",
        executablePath: null,
        serverUrl: null,
        providerConfig: null,
      },
      instanceId: "acp-1",
    });
    expect(
      evaluateSidebarThreadForkAvailability({
        thread: acpThread,
        workspace,
        liveCapabilities: null,
        availableInstanceIds: instances,
      }).allowed,
    ).toBe(true);

    // Once live ACP capabilities prove `forkSession: false`, the sidebar fork action is honestly disabled.
    const acpNoFork: ProviderCapabilities = {
      ...getDefaultProviderCapabilities("acp"),
      forkSession: false,
    };
    expect(
      evaluateSidebarThreadForkAvailability({
        thread: acpThread,
        workspace,
        liveCapabilities: acpNoFork,
        availableInstanceIds: instances,
      }).disabledReasonKey,
    ).toBe("thread.forkDisabledUnsupported");
  });

  test("distinguishes tail vs earlier turns per binding segment and enforces deleted historical instance checks", () => {
    const workspace = makeWorkspace();
    const turn1 = makeTurn({
      id: "t1",
      ordinal: 1,
      instanceId: "acp-1",
      provider: "acp",
    });
    const turn2 = makeTurn({
      id: "t2",
      ordinal: 2,
      instanceId: "acp-1",
      provider: "acp",
    });
    const turn3 = makeTurn({
      id: "t3",
      ordinal: 3,
      instanceId: "claude-default",
      provider: "claude",
    });
    const turns = [turn1, turn2, turn3];

    expect(isEarlierTurnInBinding(turns, turn1)).toBe(true);
    expect(isEarlierTurnInBinding(turns, turn2)).toBe(false);
    expect(isEarlierTurnInBinding(turns, turn3)).toBe(false);

    const thread = makeThread();
    const acpWithFork: ProviderCapabilities = {
      ...getDefaultProviderCapabilities("acp"),
      forkSession: true,
      forkAtTurn: false,
    };

    // Earlier turn on ACP cannot use turn-level fork because ACP never supports `forkAtTurn`.
    const acpThread = makeThread({
      provider: {
        provider: "acp",
        instanceId: "acp-1",
        executablePath: null,
        serverUrl: null,
        providerConfig: null,
      },
      instanceId: "acp-1",
    });
    expect(
      evaluateTurnForkAvailability({
        thread: acpThread,
        turn: turn1,
        turns: [turn1, turn2],
        workspace,
        liveCapabilities: acpWithFork,
        hasActiveWork: false,
        availableInstanceIds: new Set(["acp-1"]),
      }),
    ).toEqual({
      allowed: false,
      disabledReasonKey: "thread.forkDisabledAtTurnUnsupported",
      requiresTurnFork: true,
    });

    // Tail turn on ACP with negotiated `forkSession: true` is allowed.
    expect(
      evaluateTurnForkAvailability({
        thread: acpThread,
        turn: turn2,
        turns: [turn1, turn2],
        workspace,
        liveCapabilities: acpWithFork,
        hasActiveWork: false,
        availableInstanceIds: new Set(["acp-1"]),
      }).allowed,
    ).toBe(true);

    // Historical turn belonging to a deleted provider instance is blocked even if the thread switched to a live instance.
    expect(
      evaluateTurnForkAvailability({
        thread,
        turn: turn2,
        turns,
        workspace,
        liveCapabilities: getDefaultProviderCapabilities("claude"),
        hasActiveWork: false,
        availableInstanceIds: new Set(["claude-default"]),
      }).disabledReasonKey,
    ).toBe("thread.forkDisabledInstanceDeleted");

    // Completed historical turn may fork while a later standard turn streams; active compaction or running target still blocks.
    const activeTurn = makeTurn({
      id: "t4",
      ordinal: 4,
      status: "running",
      instanceId: "claude-default",
      provider: "claude",
    });
    const codexCaps: ProviderCapabilities = {
      ...getDefaultProviderCapabilities("codex"),
      forkAtTurn: true,
    };
    expect(
      evaluateTurnForkAvailability({
        thread: makeThread({
          provider: {
            provider: "codex",
            instanceId: "claude-default",
            executablePath: null,
            serverUrl: null,
            providerConfig: null,
          },
        }),
        turn: makeTurn({
          id: "turn3-codex",
          ordinal: 3,
          status: "completed",
          instanceId: "claude-default",
          provider: "codex",
        }),
        turns: [...turns, activeTurn],
        workspace,
        liveCapabilities: codexCaps,
        hasActiveWork: true,
        hasActiveCompaction: false,
        availableInstanceIds: new Set(["claude-default", "acp-1"]),
      }),
    ).toEqual({
      allowed: true,
      disabledReasonKey: null,
      requiresTurnFork: true,
    });

    expect(
      evaluateTurnForkAvailability({
        thread,
        turn: makeTurn({
          id: "t3-done",
          ordinal: 3,
          status: "completed",
          instanceId: "claude-default",
          provider: "claude",
        }),
        turns: [...turns, activeTurn],
        workspace,
        liveCapabilities: codexCaps,
        hasActiveWork: true,
        hasActiveCompaction: false,
        hasPendingInteraction: true,
        availableInstanceIds: new Set(["claude-default", "acp-1"]),
      }),
    ).toEqual({
      allowed: false,
      disabledReasonKey: "thread.forkDisabledActiveTurn",
      requiresTurnFork: true,
    });

    expect(
      evaluateTurnForkAvailability({
        thread,
        turn: activeTurn,
        turns: [...turns, activeTurn],
        workspace,
        liveCapabilities: getDefaultProviderCapabilities("claude"),
        hasActiveWork: true,
        hasActiveCompaction: false,
        availableInstanceIds: new Set(["claude-default", "acp-1"]),
      }).disabledReasonKey,
    ).toBe("thread.forkDisabledActiveTurn");

    expect(
      evaluateTurnForkAvailability({
        thread,
        turn: turn3,
        turns,
        workspace,
        liveCapabilities: getDefaultProviderCapabilities("claude"),
        hasActiveWork: true,
        hasActiveCompaction: true,
        availableInstanceIds: new Set(["claude-default", "acp-1"]),
      }).disabledReasonKey,
    ).toBe("thread.forkDisabledActiveTurn");
  });
});

describe("executeForkThread command seam", () => {
  test("upserts child thread into flat THREADS_QUERY_KEY cache and auto-switches active thread", async () => {
    const queryClient = new QueryClient();
    const parent = makeThread();
    const child = makeThread({
      id: "th-child",
      title: "Refactor runtime (分支)",
      nativeSessionId: "sess-child-2",
      forkedFromThreadId: parent.id,
      forkedFromTurnId: "turn-1",
      forkedFromTurnOrdinal: 1,
      worktreePath: "/repo/.worktrees/pamu-fork",
      worktreeBranch: "pamu/fork-1",
    });
    queryClient.setQueryData<Thread[]>(THREADS_QUERY_KEY, [parent]);

    const captured: ForkThreadRequest[] = [];
    installTestTransports({
      agent: {
        forkThread: async (request): Promise<ForkThreadResult> => {
          captured.push(request);
          return {
            thread: child,
            sourceThreadId: parent.id,
            sourceTurnId: "turn-1",
            sourceTurnOrdinal: 1,
            createdWorktree: true,
            worktreeBootstrap: {
              copiedIncludeFiles: [".env.local"],
              skippedIncludeFilesCount: 0,
              truncatedByFileLimit: false,
              truncatedByByteLimit: false,
              setupHook: { command: "bun install", autoRunEnabled: true },
              setupDiagnostic: null,
            },
          };
        },
      },
    });
    const result = await executeForkThread(
      {
        sourceThreadId: parent.id,
        upToTurnId: "turn-1",
        target: "new_worktree",
      },
      queryClient,
    );

    expect(result?.thread.id).toBe("th-child");
    expect(
      useWorkbenchSyncStore.getState().pendingWorktreeBootstrap?.worktreePath,
    ).toBe("/repo/.worktrees/pamu-fork");
    expect(
      useWorkbenchSyncStore.getState().pendingWorktreeBootstrap?.bootstrap
        .copiedIncludeFiles,
    ).toEqual([".env.local"]);
    const pendingBootstrap =
      useWorkbenchSyncStore.getState().pendingWorktreeBootstrap;
    if (pendingBootstrap) {
      useWorkbenchSyncStore
        .getState()
        .consumePendingWorktreeBootstrap(pendingBootstrap.seq);
    }
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      sourceThreadId: parent.id,
      upToTurnId: "turn-1",
      target: "new_worktree",
      carryUncommittedChanges: false,
    });

    // Sidebar cache remains flat with child prepended alongside parent.
    const cached = queryClient.getQueryData<Thread[]>(THREADS_QUERY_KEY) ?? [];
    expect(cached.map((t) => t.id)).toEqual(["th-child", "th-parent"]);

    // Active navigation automatically switches to the newly forked child thread.
    const nav = useNavigationStore.getState();
    expect(nav.activeThreadId).toBe("th-child");
    expect(nav.activeWorkspaceId).toBe("ws-1");
  });

  test("forwards carryUncommittedChanges: true when requested on new_worktree fork", async () => {
    const queryClient = new QueryClient();
    const parent = makeThread();
    const child = makeThread({
      id: "th-child-carry",
      worktreePath: "/repo/.worktrees/pamu-carry",
      worktreeBranch: "pamu/carry-1",
    });
    const captured: ForkThreadRequest[] = [];
    installTestTransports({
      agent: {
        forkThread: async (request): Promise<ForkThreadResult> => {
          captured.push(request);
          return {
            thread: child,
            sourceThreadId: parent.id,
            sourceTurnId: null,
            sourceTurnOrdinal: null,
            createdWorktree: true,
            worktreeBootstrap: null,
          };
        },
      },
    });

    await executeForkThread(
      {
        sourceThreadId: parent.id,
        target: "new_worktree",
        carryUncommittedChanges: true,
      },
      queryClient,
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      sourceThreadId: parent.id,
      target: "new_worktree",
      carryUncommittedChanges: true,
    });
  });

  test("surfaces failure via appToast without mutating active thread selection", async () => {
    const queryClient = new QueryClient();
    useNavigationStore.getState().selectThread("th-parent", "ws-1");

    installTestTransports({
      agent: {
        forkThread: async () => {
          throw new Error("fork failed on backend");
        },
      },
    });
    const toast = createToastCapture();
    try {
      const result = await executeForkThread(
        {
          sourceThreadId: "th-parent",
          target: "current_root",
        },
        queryClient,
      );

      expect(result).toBeNull();
      expect(useNavigationStore.getState().activeThreadId).toBe("th-parent");
      expect(toast.latestError()).toContain("fork failed on backend");
    } finally {
      toast.dispose();
    }
  });
});

describe("ForkNoticeDivider and AssistantMessageRow rendering", () => {
  test("omits blank user bubble for synthetic fork-notice-only turns and renders fork divider copy", async () => {
    const noticeItem: ForkNoticeTurnItem = {
      kind: "fork_notice",
      id: "fn-1",
      sourceThreadId: "th-parent",
      sourceThreadTitle: "Refactor runtime",
      sourceTurnId: "turn-2",
      sourceTurnOrdinal: 2,
      createdAt: 3000,
    };
    const syntheticTurn = makeTurn({
      id: "turn-fn",
      prompt: "",
      response: "",
      items: [noticeItem],
    });

    const rows = buildTimelineRows([syntheticTurn]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.showUserRow).toBe(false);

    const htmlZh = await renderInLocale(
      "zh-CN",
      createElement(ForkNoticeDivider, { item: noticeItem }),
    );
    expect(htmlZh).toContain('data-testid="fork-notice-divider"');
    expect(htmlZh).toContain("分叉自「Refactor runtime」第 #2 条回复");
    expect(htmlZh).toContain("未修改工作区文件，需回退请使用检查点");
    expect(htmlZh).toContain('data-testid="fork-notice-jump-parent"');

    const htmlEn = await renderInLocale(
      "en-US",
      createElement(ForkNoticeDivider, { item: noticeItem }),
    );
    expect(htmlEn).toContain(
      "Forked from &quot;Refactor runtime&quot; at reply #2",
    );
    expect(htmlEn).toContain("Workspace files unchanged");
    expect(htmlEn).toContain('data-testid="fork-notice-jump-parent"');
  });

  test("renders turn-tail fork action bar on completed standard turns and suppresses on synthetic or running turns", async () => {
    const completedTurn = makeTurn({ id: "turn-ok", status: "completed" });
    const runningTurn = makeTurn({
      id: "turn-run",
      status: "running",
      completedAt: null,
    });
    const forkContext: ThreadForkContext = {
      isGitRepo: true,
      forkingTurnId: null,
      resolveTurnForkAvailability: () => ({
        allowed: true,
        disabledReasonKey: null,
        requiresTurnFork: false,
      }),
      onForkAtTurn: () => {},
      onJumpToParentThread: () => {},
    };

    const completedHtml = await renderInLocale(
      "zh-CN",
      createElement(AssistantMessageRow, {
        threadId: "th-parent",
        turn: completedTurn,
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        matches: [],
        activeMatchIndex: -1,
        forkContext,
      }),
    );
    expect(completedHtml).toContain('data-testid="turn-hover-actions"');
    expect(completedHtml).toContain('data-testid="turn-fork-button"');
    expect(completedHtml).toContain("从此处分叉");

    const runningHtml = await renderInLocale(
      "zh-CN",
      createElement(AssistantMessageRow, {
        threadId: "th-parent",
        turn: runningTurn,
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        matches: [],
        activeMatchIndex: -1,
        forkContext,
      }),
    );
    expect(runningHtml).not.toContain('data-testid="turn-hover-actions"');
  });

  test("openThreadAtTurn selects parent thread without priming search", () => {
    useNavigationStore.getState().openThreadAtTurn({
      threadId: "th-parent",
      workspaceId: "ws-1",
      turnId: "turn-2",
    });

    expect(useNavigationStore.getState().activeThreadId).toBe("th-parent");
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-1");
    expect(useNavigationStore.getState().searchOpen).toBe(false);
    expect(useNavigationStore.getState().primedSearch).toBeNull();
  });

  test("ForkDestinationMenuItems shows carry-uncommitted-changes option only when dirty in zh-CN and en-US", async () => {
    const cleanHtml = await renderInLocale(
      "zh-CN",
      createElement(
        DropdownMenu,
        { open: true },
        createElement(ForkDestinationMenuItems, {
          hasUncommittedChanges: false,
          onSelect: () => {},
        }),
      ),
    );
    expect(cleanHtml).toContain('data-testid="fork-target-current-root"');
    expect(cleanHtml).toContain('data-testid="fork-target-new-worktree"');
    expect(cleanHtml).not.toContain(
      'data-testid="fork-target-new-worktree-carry"',
    );

    const dirtyZhHtml = await renderInLocale(
      "zh-CN",
      createElement(
        DropdownMenu,
        { open: true },
        createElement(ForkDestinationMenuItems, {
          hasUncommittedChanges: true,
          onSelect: () => {},
        }),
      ),
    );
    expect(dirtyZhHtml).toContain(
      'data-testid="fork-target-new-worktree-carry"',
    );
    expect(dirtyZhHtml).toContain("在新工作副本中分叉（携带未提交改动）");

    const dirtyEnHtml = await renderInLocale(
      "en-US",
      createElement(
        DropdownMenu,
        { open: true },
        createElement(ForkDestinationMenuItems, {
          hasUncommittedChanges: true,
          onSelect: () => {},
        }),
      ),
    );
    expect(dirtyEnHtml).toContain(
      'data-testid="fork-target-new-worktree-carry"',
    );
    expect(dirtyEnHtml).toContain(
      "Fork into a new worktree copy (carry uncommitted changes)",
    );
  });
});
