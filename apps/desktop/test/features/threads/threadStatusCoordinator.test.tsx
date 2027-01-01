/**
 * Unit tests for `ThreadStatusCoordinator`, `ThreadStatusCoordinatorBody`,
 * `buildThreadStatusQueue`, persistent imported-origin dismissal in `useLifecycleStore`,
 * and elevated top alert tracking for PR panel auto-collapse.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { ProviderNotice, Thread, Workspace } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { ThreadStatusCoordinatorBody } from "@/features/threads/ThreadStatusCoordinator";
import {
  buildThreadStatusQueue,
  hasElevatedTopAlert,
} from "@/features/threads/threadStatusModel";
import i18n from "@/i18n";
import {
  MAX_DISMISSED_IMPORTED_ORIGIN_THREAD_IDS,
  useLifecycleStore,
} from "@/state";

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
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Status coordinator test",
    isTitleLocked: false,
    nativeSessionId: null,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    importSourceProviderId: "claude",
    isImportHistoryTruncated: false,
    importedAt: 1_700_000_000_000,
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

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-1",
    path: "/repo/pamu",
    name: "Pamu",
    available: false,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1_000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
    ...overrides,
  };
}

const SAMPLE_NOTICE: ProviderNotice = {
  kind: "permission_downgraded",
  requestedMode: "full_access",
  effectiveMode: "read_only",
};

const NOOP_HANDLERS = {
  onRelocateWorkspace: () => {},
  onRetryStream: () => {},
  onDismissProviderNotice: () => {},
  onDismissImportedOrigin: () => {},
  onRunWorktreeSetup: () => {},
  onSkipWorktreeSetup: () => {},
  runningSetup: false,
};

async function renderInLocale(
  locale: "en-US" | "zh-CN",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));
}

afterEach(() => {
  resetAppStateForTests();
});

describe("buildThreadStatusQueue & hasElevatedTopAlert", () => {
  test("orders alerts by severity: streamError > workspaceMissing > providerNotice > pendingWorktreeSetup > importedOrigin", () => {
    const queue = buildThreadStatusQueue({
      threadId: "thread-1",
      thread: makeThread(),
      providerLabel: "Claude Code",
      workspaceMissing: true,
      workspace: makeWorkspace(),
      streamError: "Connection lost",
      notices: [SAMPLE_NOTICE],
      dismissedProviderNoticeKeys: {},
      dismissedImportedOriginThreadIds: {},
      pendingWorktreeSetup: {
        threadId: "thread-1",
        workspaceId: "ws-1",
        workspaceName: "Pamu",
        worktreePath: "/data/worktrees/wt1/pamu",
        command: "bun install",
      },
    });

    expect(queue.map((item) => item.kind)).toEqual([
      "stream_error",
      "workspace_missing",
      "provider_notice",
      "pending_worktree_setup",
      "imported_origin",
    ]);
    expect(queue.map((item) => item.priority)).toEqual([0, 1, 2, 3, 4]);
    expect(hasElevatedTopAlert(queue)).toBe(true);
  });

  test("hasElevatedTopAlert is false when only info or neutral alerts are active", () => {
    const queue = buildThreadStatusQueue({
      threadId: "thread-1",
      thread: makeThread(),
      providerLabel: "Claude Code",
      workspaceMissing: false,
      workspace: makeWorkspace({ available: true }),
      streamError: null,
      notices: [],
      dismissedProviderNoticeKeys: {},
      dismissedImportedOriginThreadIds: {},
      pendingWorktreeSetup: {
        threadId: "thread-1",
        workspaceId: "ws-1",
        workspaceName: "Pamu",
        worktreePath: "/data/worktrees/wt1/pamu",
        command: "bun install",
      },
    });

    expect(queue.map((item) => item.kind)).toEqual([
      "pending_worktree_setup",
      "imported_origin",
    ]);
    expect(hasElevatedTopAlert(queue)).toBe(false);
  });
});

describe("ThreadStatusCoordinator rendering & persistence", () => {
  test("renders at most one primary banner with +N alerts toggle and shows remaining alerts in overflow menu", async () => {
    const queue = buildThreadStatusQueue({
      threadId: "thread-1",
      thread: makeThread(),
      providerLabel: "Claude Code",
      workspaceMissing: true,
      workspace: makeWorkspace(),
      streamError: "Stream disconnected",
      notices: [SAMPLE_NOTICE],
      dismissedProviderNoticeKeys: {},
      dismissedImportedOriginThreadIds: {},
      pendingWorktreeSetup: {
        threadId: "thread-1",
        workspaceId: "ws-1",
        workspaceName: "Pamu",
        worktreePath: "/data/worktrees/wt1/pamu",
        command: "bun install",
      },
    });

    const collapsedHtml = await renderInLocale(
      "en-US",
      createElement(ThreadStatusCoordinatorBody, {
        queue,
        handlers: NOOP_HANDLERS,
      }),
    );

    expect(collapsedHtml).toContain('data-testid="thread-status-coordinator"');
    expect(collapsedHtml).toContain('data-testid="thread-status-stream-error"');
    expect(collapsedHtml).toContain(
      'data-testid="thread-status-overflow-toggle"',
    );
    expect(collapsedHtml).toContain("+4 alerts");
    // Secondary alerts stay hidden until the overflow dropdown is opened.
    expect(collapsedHtml).not.toContain(
      'data-testid="thread-status-overflow-menu"',
    );
    expect(collapsedHtml).not.toContain(
      'data-testid="thread-status-workspace-missing"',
    );

    const expandedHtml = await renderInLocale(
      "en-US",
      createElement(ThreadStatusCoordinatorBody, {
        queue,
        handlers: NOOP_HANDLERS,
        defaultOverflowOpen: true,
      }),
    );

    expect(expandedHtml).toContain('data-testid="thread-status-overflow-menu"');
    expect(expandedHtml).toContain(
      'data-testid="thread-status-workspace-missing"',
    );
    expect(expandedHtml).toContain(
      'data-testid="provider-notice-permission_downgraded"',
    );
    expect(expandedHtml).toContain(
      'data-testid="thread-status-worktree-setup"',
    );
    expect(expandedHtml).toContain(
      'data-testid="imported-thread-origin-banner"',
    );
  });

  test("renders inline pending worktree setup banner with Run, Always run, and Skip actions", async () => {
    const queue = buildThreadStatusQueue({
      threadId: "thread-setup",
      thread: makeThread({ id: "thread-setup", importedAt: null }),
      providerLabel: "Claude Code",
      workspaceMissing: false,
      workspace: makeWorkspace({ available: true }),
      streamError: null,
      notices: [],
      dismissedProviderNoticeKeys: {},
      dismissedImportedOriginThreadIds: {},
      pendingWorktreeSetup: {
        threadId: "thread-setup",
        workspaceId: "ws-1",
        workspaceName: "Pamu",
        worktreePath: "/data/worktrees/wt1/pamu",
        command: "bun install && bun run build",
      },
    });

    const html = await renderInLocale(
      "en-US",
      createElement(ThreadStatusCoordinatorBody, {
        queue,
        handlers: NOOP_HANDLERS,
      }),
    );

    expect(html).toContain('data-testid="thread-status-worktree-setup"');
    expect(html).toContain("bun install &amp;&amp; bun run build");
    expect(html).toContain('data-testid="worktree-setup-inline-run"');
    expect(html).toContain('data-testid="worktree-setup-inline-always-run"');
    expect(html).toContain('data-testid="worktree-setup-inline-skip"');
    expect(html).not.toContain('data-testid="thread-status-overflow-toggle"');
  });

  test("persists ImportedThreadOriginBanner dismissal per thread in useLifecycleStore with bounded LRU cap", async () => {
    useLifecycleStore.getState().dismissImportedOrigin("thread-1");
    const dismissedMap =
      useLifecycleStore.getState().dismissedImportedOriginThreadIds;

    const dismissedQueue = buildThreadStatusQueue({
      threadId: "thread-1",
      thread: makeThread({ id: "thread-1" }),
      providerLabel: "Claude Code",
      workspaceMissing: false,
      workspace: makeWorkspace({ available: true }),
      streamError: null,
      notices: [],
      dismissedProviderNoticeKeys: {},
      dismissedImportedOriginThreadIds: dismissedMap,
      pendingWorktreeSetup: null,
    });
    expect(dismissedQueue).toHaveLength(0);

    // Another thread still sees its own imported origin banner.
    const otherQueue = buildThreadStatusQueue({
      threadId: "thread-2",
      thread: makeThread({ id: "thread-2" }),
      providerLabel: "Claude Code",
      workspaceMissing: false,
      workspace: makeWorkspace({ available: true }),
      streamError: null,
      notices: [],
      dismissedProviderNoticeKeys: {},
      dismissedImportedOriginThreadIds: dismissedMap,
      pendingWorktreeSetup: null,
    });
    expect(otherQueue.map((item) => item.kind)).toEqual(["imported_origin"]);

    // Bounded LRU eviction holds at MAX_DISMISSED_IMPORTED_ORIGIN_THREAD_IDS.
    for (let i = 0; i < MAX_DISMISSED_IMPORTED_ORIGIN_THREAD_IDS + 10; i++) {
      useLifecycleStore.getState().dismissImportedOrigin(`t-${i}`);
    }
    const keys = Object.keys(
      useLifecycleStore.getState().dismissedImportedOriginThreadIds,
    );
    expect(keys.length).toBe(MAX_DISMISSED_IMPORTED_ORIGIN_THREAD_IDS);
    expect(
      useLifecycleStore.getState().dismissedImportedOriginThreadIds["t-0"],
    ).toBeUndefined();
    expect(
      useLifecycleStore.getState().dismissedImportedOriginThreadIds[
        `t-${MAX_DISMISSED_IMPORTED_ORIGIN_THREAD_IDS + 9}`
      ],
    ).toBe(true);
  });

  test("tracks elevatedTopAlertThreadIds per thread in useLifecycleStore", () => {
    const lifecycle = useLifecycleStore.getState();
    lifecycle.setThreadTopAlertElevated("thread-1", true);
    expect(
      useLifecycleStore.getState().elevatedTopAlertThreadIds["thread-1"],
    ).toBe(true);

    lifecycle.setThreadTopAlertElevated("thread-1", false);
    expect(
      useLifecycleStore.getState().elevatedTopAlertThreadIds["thread-1"],
    ).toBeUndefined();
  });
});
