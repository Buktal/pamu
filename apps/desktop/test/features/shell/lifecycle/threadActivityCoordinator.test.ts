/**
 * Integration tests for the shell thread activity & notification coordinator.
 * Verifies background sidebar status updates without per-thread projection subscriptions,
 * unfocused OS notifications, focused jump toasts, focus/view unread clearing,
 * and notification-click navigation back to the target thread.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type {
  NotificationClickedEvent,
  Thread,
  ThreadActivityEvent,
  ThreadSnapshot,
  Turn,
} from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  createEventChannel,
  installTestTransports,
} from "#test/support/transportHarness";
import { threadProjectionStore } from "@/agent/projection";
import { startThreadActivityCoordinator } from "@/features/shell/lifecycle";
import i18n from "@/i18n";
import {
  appToastManager,
  countUnreadAttentionThreads,
  mountToastHost,
  resolveThreadLiveStatus,
  THREADS_QUERY_KEY,
  useNavigationStore,
  useThreadActivityStore,
} from "@/state";

function makeThread(
  id: string,
  workspaceId: string | null = "ws-1",
  title: string | null = `Thread ${id}`,
): Thread {
  return {
    id,
    workspaceId,
    workspace: "/repo",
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
    instanceDisplayName: null,
    instanceAccentColor: null,
    instanceDeleted: false,
    title,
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
    permissionMode: "ask",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

function makeActivityEvent(
  threadId: string,
  overrides: Partial<ThreadActivityEvent> = {},
): ThreadActivityEvent {
  return {
    threadId,
    workspaceId: "ws-1",
    sideChatParentThreadId: null,
    turnId: `turn-${threadId}`,
    status: "running",
    hasPendingInteraction: false,
    completedAt: null,
    ...overrides,
  };
}

function makeSnapshot(
  threadId: string,
  status: Turn["status"],
  workspaceId = "ws-1",
): ThreadSnapshot {
  return {
    thread: makeThread(threadId, workspaceId),
    seq: 1,
    turns: [
      {
        id: `turn-${threadId}`,
        kind: "standard",
        ordinal: 1,
        instanceId: "claude",
        provider: "claude",
        modelId: null,
        status,
        permissionMode: "ask",
        prompt: "hi",
        response: "",
        attachments: [],
        references: [],
        error: null,
        items: [],
        startedAt: 1_700_000_000_000,
        completedAt: status === "completed" ? 1_700_000_005_000 : null,
        failure: null,
        checkpoint: null,
        skills: [],
      },
    ],
    requests: [],
    plan: null,
    capabilities: null,
    notices: [],
    olderCursor: null,
    hasMoreHistory: false,
    totalTurnCount: 1,
    compactionStarting: false,
    queuedFollowups: [],
    followupPauseReason: null,
    pendingImmediateFollowupId: null,
  };
}

let disposeCoordinator: (() => void) | null = null;
let addToastSpy: ReturnType<typeof spyOn> | null = null;
let windowFocused = true;
let previousDocumentDescriptor: PropertyDescriptor | undefined;
let previousWindowDescriptor: PropertyDescriptor | undefined;

function restoreGlobalDescriptor(
  key: "document" | "window",
  previous: PropertyDescriptor | undefined,
): void {
  if (previous) {
    Object.defineProperty(globalThis, key, previous);
  } else {
    Reflect.deleteProperty(globalThis, key);
  }
}

beforeEach(async () => {
  windowFocused = true;
  previousDocumentDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "document",
  );
  previousWindowDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "window",
  );
  const windowTarget = new EventTarget();
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: { hasFocus: () => windowFocused },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      addEventListener: windowTarget.addEventListener.bind(windowTarget),
      removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
      dispatchEvent: windowTarget.dispatchEvent.bind(windowTarget),
      Event,
    },
  });

  resetAppStateForTests();
  useThreadActivityStore.setState(
    useThreadActivityStore.getInitialState(),
    true,
  );
  threadProjectionStore.setState({ projections: {} });
  mountToastHost();
  await i18n.changeLanguage("en-US");
});

afterEach(async () => {
  disposeCoordinator?.();
  disposeCoordinator = null;
  addToastSpy?.mockRestore();
  addToastSpy = null;
  resetAppStateForTests();
  useThreadActivityStore.setState(
    useThreadActivityStore.getInitialState(),
    true,
  );
  threadProjectionStore.setState({ projections: {} });
  await i18n.changeLanguage("zh-CN");
  restoreGlobalDescriptor("document", previousDocumentDescriptor);
  restoreGlobalDescriptor("window", previousWindowDescriptor);
});

describe("startThreadActivityCoordinator", () => {
  test("tracks background status without projection subscription, fires settled callback, and clears unread on view/focus", async () => {
    const activityChannel = createEventChannel<ThreadActivityEvent>();
    const clickChannel = createEventChannel<NotificationClickedEvent>();
    const settled: ThreadActivityEvent[] = [];

    installTestTransports({
      shell: {
        subscribeThreadActivity: activityChannel.subscribe,
        subscribeNotificationClicked: clickChannel.subscribe,
        requestUnfocusedAttention: async () => true,
      },
    });

    const cachedThreads = [makeThread("t-bg", "ws-1", "Refactor IPC")];
    useNavigationStore.getState().selectThread("t-other", "ws-1");

    disposeCoordinator = startThreadActivityCoordinator({
      getCachedThreads: () => cachedThreads,
      onBackgroundThreadSettled: (event) => settled.push(event),
    });
    await Promise.resolve();

    expect(
      threadProjectionStore.getState().projections["t-bg"],
    ).toBeUndefined();

    // Switching to another thread still keeps background running & pending-approval live.
    activityChannel.emit(makeActivityEvent("t-bg", { status: "running" }));
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-bg"),
    ).toBe("running");
    expect(settled).toHaveLength(0);

    // Switching to Settings still keeps sidebar live state updating.
    useNavigationStore.getState().setActiveView("settings");
    activityChannel.emit(
      makeActivityEvent("t-bg", {
        status: "running",
        hasPendingInteraction: true,
      }),
    );
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-bg"),
    ).toBe("pending-approval");

    activityChannel.emit(
      makeActivityEvent("t-bg", {
        status: "completed",
        hasPendingInteraction: false,
        completedAt: 1_700_000_005_000,
      }),
    );
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-bg"),
    ).toBe("unread-complete");
    expect(settled.map((ev) => ev.status)).toEqual(["completed"]);

    // Selecting the thread clears unread immediately.
    useNavigationStore.getState().selectThread("t-bg", "ws-1");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-bg"),
    ).toBe("idle");

    // Active focused thread settlement does not invoke background settled invalidation.
    const settledBeforeFocusedFinish = settled.length;
    activityChannel.emit(makeActivityEvent("t-bg", { status: "running" }));
    activityChannel.emit(makeActivityEvent("t-bg", { status: "completed" }));
    expect(settled).toHaveLength(settledBeforeFocusedFinish);

    // Finishing the active thread while unfocused keeps unread until window regains focus.
    windowFocused = false;
    activityChannel.emit(makeActivityEvent("t-bg", { status: "running" }));
    activityChannel.emit(makeActivityEvent("t-bg", { status: "completed" }));
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-bg"),
    ).toBe("unread-complete");

    windowFocused = true;
    window.dispatchEvent(new Event("focus"));
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-bg"),
    ).toBe("idle");
  });

  test("does not flicker running or duplicate-notify when returning to a cached running projection after background completion", async () => {
    const activityChannel = createEventChannel<ThreadActivityEvent>();
    const clickChannel = createEventChannel<NotificationClickedEvent>();
    const addedToasts: unknown[] = [];
    addToastSpy = spyOn(appToastManager, "add").mockImplementation((opts) => {
      addedToasts.push(opts);
      return `toast-${addedToasts.length}`;
    });

    installTestTransports({
      shell: {
        subscribeThreadActivity: activityChannel.subscribe,
        subscribeNotificationClicked: clickChannel.subscribe,
        requestUnfocusedAttention: async () => true,
      },
    });

    useNavigationStore.getState().selectThread("t-cached", "ws-1");
    disposeCoordinator = startThreadActivityCoordinator({
      getCachedThreads: () => [makeThread("t-cached", "ws-1", "Long Task")],
    });
    await Promise.resolve();

    const cachedRunning = makeSnapshot("t-cached", "running", "ws-1");
    const cachedProjection = {
      threadId: "t-cached",
      snapshot: cachedRunning,
      status: "live" as const,
      error: null,
      gapRecoveries: 0,
      itemDetails: {},
      itemDetailOrder: [],
      hasNewerHistory: false,
      newerCursor: null,
      loadingOlder: false,
      loadingNewer: false,
      historyError: null,
      anchoredTurnId: null,
      anchorNonce: 0,
    };
    threadProjectionStore.setState({
      projections: { "t-cached": cachedProjection },
    });
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-cached"),
    ).toBe("running");

    // Switch away to t-other and settle t-cached via global broadcast.
    useNavigationStore.getState().selectThread("t-other", "ws-1");
    activityChannel.emit(
      makeActivityEvent("t-cached", { status: "completed" }),
    );
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-cached"),
    ).toBe("unread-complete");
    expect(addedToasts).toHaveLength(1);

    // Return to t-cached; simulated connecting state retains stale snapshot without flickering running.
    useNavigationStore.getState().selectThread("t-cached", "ws-1");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-cached"),
    ).toBe("idle");

    threadProjectionStore.setState({
      projections: {
        "t-cached": { ...cachedProjection, status: "connecting" },
      },
    });
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-cached"),
    ).toBe("idle");

    // Fresh completed snapshot arriving later while viewing must not emit a duplicate toast.
    threadProjectionStore.setState({
      projections: {
        "t-cached": {
          ...cachedProjection,
          status: "live",
          snapshot: makeSnapshot("t-cached", "completed", "ws-1"),
        },
      },
    });
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-cached"),
    ).toBe("idle");
    expect(addedToasts).toHaveLength(1);
  });

  test("falls back to non-blocking toast when document is blurred but host window stays focused", async () => {
    const activityChannel = createEventChannel<ThreadActivityEvent>();
    const clickChannel = createEventChannel<NotificationClickedEvent>();
    const addedToasts: Array<{
      description?: unknown;
      type?: unknown;
      data?: { action?: { label: string; onClick: () => void } };
    }> = [];
    addToastSpy = spyOn(appToastManager, "add").mockImplementation((opts) => {
      addedToasts.push(opts);
      return "fallback-toast";
    });

    installTestTransports({
      shell: {
        subscribeThreadActivity: activityChannel.subscribe,
        subscribeNotificationClicked: clickChannel.subscribe,
        requestUnfocusedAttention: async () => false,
      },
    });

    windowFocused = false;
    useNavigationStore.getState().selectThread("t-active", "ws-1");
    disposeCoordinator = startThreadActivityCoordinator({
      getCachedThreads: () => [
        makeThread("t-other", "ws-3", "Fallback Job"),
        makeThread("t-active", "ws-1", "Active Job"),
      ],
    });
    await Promise.resolve();

    activityChannel.emit(
      makeActivityEvent("t-other", { workspaceId: "ws-3", status: "running" }),
    );
    activityChannel.emit(
      makeActivityEvent("t-other", {
        workspaceId: "ws-3",
        status: "completed",
      }),
    );
    await Promise.resolve();

    expect(addedToasts.map((entry) => entry.type)).toEqual(["success"]);
    expect(addedToasts[0]?.data?.action?.label).toBe("Open chat");

    // Viewed thread suppresses fallback toast even if host reports window still focused.
    activityChannel.emit(
      makeActivityEvent("t-active", { workspaceId: "ws-1", status: "running" }),
    );
    activityChannel.emit(
      makeActivityEvent("t-active", {
        workspaceId: "ws-1",
        status: "completed",
      }),
    );
    await Promise.resolve();
    expect(addedToasts).toHaveLength(1);
  });

  test("dispatches native unfocused OS notifications with target metadata and zero in-app toasts", async () => {
    const activityChannel = createEventChannel<ThreadActivityEvent>();
    const clickChannel = createEventChannel<NotificationClickedEvent>();
    const attentionCalls: Array<{
      critical?: boolean;
      notification?: {
        title: string;
        body?: string;
        threadId?: string;
        workspaceId?: string;
      };
    }> = [];
    const addedToasts: unknown[] = [];
    addToastSpy = spyOn(appToastManager, "add").mockImplementation((opts) => {
      addedToasts.push(opts);
      return "toast-id";
    });

    installTestTransports({
      shell: {
        subscribeThreadActivity: activityChannel.subscribe,
        subscribeNotificationClicked: clickChannel.subscribe,
        requestUnfocusedAttention: async (critical, notification) => {
          attentionCalls.push({ critical, notification });
          return true;
        },
      },
    });

    windowFocused = false;
    useNavigationStore.getState().selectThread("t-bg", "ws-2");
    disposeCoordinator = startThreadActivityCoordinator({
      getCachedThreads: () => [makeThread("t-bg", "ws-2", "Background Job")],
    });
    await Promise.resolve();

    activityChannel.emit(
      makeActivityEvent("t-bg", { workspaceId: "ws-2", status: "running" }),
    );
    activityChannel.emit(
      makeActivityEvent("t-bg", {
        workspaceId: "ws-2",
        status: "running",
        hasPendingInteraction: true,
      }),
    );
    activityChannel.emit(
      makeActivityEvent("t-bg", {
        workspaceId: "ws-2",
        status: "failed",
        hasPendingInteraction: false,
      }),
    );

    expect(addedToasts).toHaveLength(0);
    expect(attentionCalls).toEqual([
      {
        critical: true,
        notification: {
          title: "Pamu needs your input",
          body: 'Chat "Background Job" is waiting for approval or an answer.',
          threadId: "t-bg",
          workspaceId: "ws-2",
        },
      },
      {
        critical: false,
        notification: {
          title: "Pamu chat failed",
          body: 'Chat "Background Job" failed. Open to inspect details.',
          threadId: "t-bg",
          workspaceId: "ws-2",
        },
      },
    ]);
  });

  test("emits focused off-thread jump toasts and suppresses on-thread focused toasts", async () => {
    const activityChannel = createEventChannel<ThreadActivityEvent>();
    const clickChannel = createEventChannel<NotificationClickedEvent>();
    const attentionCalls: unknown[] = [];
    const addedToasts: Array<{
      description?: unknown;
      type?: unknown;
      data?: { action?: { label: string; onClick: () => void } };
    }> = [];
    addToastSpy = spyOn(appToastManager, "add").mockImplementation((opts) => {
      addedToasts.push(opts);
      return `toast-${addedToasts.length}`;
    });

    installTestTransports({
      shell: {
        subscribeThreadActivity: activityChannel.subscribe,
        subscribeNotificationClicked: clickChannel.subscribe,
        requestUnfocusedAttention: async (critical, notification) => {
          attentionCalls.push({ critical, notification });
          return true;
        },
      },
    });

    useNavigationStore.getState().selectThread("t-active", "ws-1");
    disposeCoordinator = startThreadActivityCoordinator({
      getCachedThreads: () => [
        makeThread("t-other", "ws-9", "Deploy Check"),
        makeThread("t-active", "ws-1", "Current Work"),
      ],
    });
    await Promise.resolve();

    // Off-thread pending approval + failed notifications appear as actionable jump toasts.
    activityChannel.emit(
      makeActivityEvent("t-other", { workspaceId: "ws-9", status: "running" }),
    );
    activityChannel.emit(
      makeActivityEvent("t-other", {
        workspaceId: "ws-9",
        status: "running",
        hasPendingInteraction: true,
      }),
    );
    activityChannel.emit(
      makeActivityEvent("t-other", {
        workspaceId: "ws-9",
        status: "failed",
        hasPendingInteraction: false,
      }),
    );

    expect(attentionCalls).toHaveLength(0);
    expect(addedToasts.map((entry) => entry.type)).toEqual(["info", "error"]);
    const failedToast = addedToasts[1];
    expect(failedToast?.data?.action?.label).toBe("Open chat");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-other"),
    ).toBe("unread-failed");

    // Clicking the toast action navigates directly to t-other and clears unread.
    failedToast?.data?.action?.onClick();
    expect(useNavigationStore.getState().activeView).toBe("home");
    expect(useNavigationStore.getState().activeThreadId).toBe("t-other");
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-9");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-other"),
    ).toBe("idle");

    // Active focused thread completion suppresses both toast and OS notification.
    activityChannel.emit(
      makeActivityEvent("t-other", { workspaceId: "ws-9", status: "running" }),
    );
    activityChannel.emit(
      makeActivityEvent("t-other", {
        workspaceId: "ws-9",
        status: "completed",
      }),
    );
    expect(addedToasts).toHaveLength(2);
    expect(attentionCalls).toHaveLength(0);
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-other"),
    ).toBe("idle");
  });

  test("navigates to target thread/workspace and clears unread when OS notification is clicked", async () => {
    const activityChannel = createEventChannel<ThreadActivityEvent>();
    const clickChannel = createEventChannel<NotificationClickedEvent>();

    installTestTransports({
      shell: {
        subscribeThreadActivity: activityChannel.subscribe,
        subscribeNotificationClicked: clickChannel.subscribe,
        requestUnfocusedAttention: async () => true,
      },
    });

    windowFocused = false;
    useNavigationStore.getState().setActiveView("settings");
    disposeCoordinator = startThreadActivityCoordinator({
      getCachedThreads: () => [makeThread("t-notify", "ws-7", "Audit")],
    });
    await Promise.resolve();

    activityChannel.emit(
      makeActivityEvent("t-notify", { workspaceId: "ws-7", status: "running" }),
    );
    activityChannel.emit(
      makeActivityEvent("t-notify", {
        workspaceId: "ws-7",
        status: "completed",
      }),
    );
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-notify"),
    ).toBe("unread-complete");

    clickChannel.emit({ threadId: "t-notify", workspaceId: "ws-7" });

    expect(useNavigationStore.getState().activeView).toBe("home");
    expect(useNavigationStore.getState().activeThreadId).toBe("t-notify");
    expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-7");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-notify"),
    ).toBe("idle");
  });

  test("isolates side-chat activity events even when no side-chat tab is open", async () => {
    const activityChannel = createEventChannel<ThreadActivityEvent>();
    const clickChannel = createEventChannel<NotificationClickedEvent>();
    const settled: ThreadActivityEvent[] = [];
    const addedToasts: unknown[] = [];
    addToastSpy = spyOn(appToastManager, "add").mockImplementation((opts) => {
      addedToasts.push(opts);
      return `toast-${addedToasts.length}`;
    });

    installTestTransports({
      shell: {
        subscribeThreadActivity: activityChannel.subscribe,
        subscribeNotificationClicked: clickChannel.subscribe,
        requestUnfocusedAttention: async () => true,
      },
    });

    useNavigationStore.getState().selectThread("parent-1", "ws-1");
    disposeCoordinator = startThreadActivityCoordinator({
      onBackgroundThreadSettled: (event) => settled.push(event),
    });
    await Promise.resolve();

    activityChannel.emit(
      makeActivityEvent("side-closed-1", {
        workspaceId: "ws-1",
        sideChatParentThreadId: "parent-1",
        status: "running",
      }),
    );
    activityChannel.emit(
      makeActivityEvent("side-closed-1", {
        workspaceId: "ws-1",
        sideChatParentThreadId: "parent-1",
        status: "completed",
      }),
    );

    expect(addedToasts).toHaveLength(0);
    expect(settled).toHaveLength(0);
    expect(useNavigationStore.getState().activeThreadId).toBe("parent-1");
    expect(
      resolveThreadLiveStatus(
        useThreadActivityStore.getState(),
        "side-closed-1",
      ),
    ).toBe("idle");
  });

  test("tracks pending side-chat approvals and notifies when window is unfocused", async () => {
    const activityChannel = createEventChannel<ThreadActivityEvent>();
    const clickChannel = createEventChannel<NotificationClickedEvent>();
    let attentionCount = 0;
    windowFocused = false;

    installTestTransports({
      shell: {
        subscribeThreadActivity: activityChannel.subscribe,
        subscribeNotificationClicked: clickChannel.subscribe,
        requestUnfocusedAttention: async () => {
          attentionCount += 1;
          return true;
        },
      },
    });

    useNavigationStore.getState().selectThread("parent-1", "ws-1");
    disposeCoordinator = startThreadActivityCoordinator({
      onBackgroundThreadSettled: () => {},
    });
    await Promise.resolve();

    activityChannel.emit(
      makeActivityEvent("side-approval-1", {
        workspaceId: "ws-1",
        sideChatParentThreadId: "parent-1",
        status: "running",
        hasPendingInteraction: true,
      }),
    );
    await Promise.resolve();

    expect(
      useThreadActivityStore.getState().pendingSideChatApprovalByThreadId[
        "side-approval-1"
      ],
    ).toBe("parent-1");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "parent-1"),
    ).toBe("pending-approval");
    expect(
      resolveThreadLiveStatus(
        useThreadActivityStore.getState(),
        "side-approval-1",
      ),
    ).toBe("pending-approval");
    expect(countUnreadAttentionThreads(useThreadActivityStore.getState())).toBe(
      1,
    );
    expect(attentionCount).toBe(1);

    // Projection snapshot hydration for a side chat maps child -> parent cleanly as well.
    const sideProjSnapshot: ThreadSnapshot = {
      ...makeSnapshot("side-proj-1", "running", "ws-1"),
      thread: {
        ...makeThread("side-proj-1", "ws-1", "Side Proj"),
        sideChatParentThreadId: "parent-2",
      },
      requests: [
        {
          id: "req-side-1",
          turnId: "turn-side-proj-1",
          kind: "approval",
          title: "Approve tool",
          detail: "echo hi",
          options: [],
        },
      ],
    };
    threadProjectionStore.setState({
      projections: {
        "side-proj-1": {
          threadId: "side-proj-1",
          snapshot: sideProjSnapshot,
          status: "live",
          error: null,
          gapRecoveries: 0,
          itemDetails: {},
          itemDetailOrder: [],
          hasNewerHistory: false,
          newerCursor: null,
          loadingOlder: false,
          loadingNewer: false,
          historyError: null,
          anchoredTurnId: null,
          anchorNonce: 0,
        },
      },
    });
    expect(
      useThreadActivityStore.getState().pendingSideChatApprovalByThreadId[
        "side-proj-1"
      ],
    ).toBe("parent-2");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "parent-2"),
    ).toBe("pending-approval");
    expect(countUnreadAttentionThreads(useThreadActivityStore.getState())).toBe(
      2,
    );

    activityChannel.emit(
      makeActivityEvent("side-approval-1", {
        workspaceId: "ws-1",
        sideChatParentThreadId: "parent-1",
        status: "running",
        hasPendingInteraction: false,
      }),
    );
    expect(
      useThreadActivityStore.getState().pendingSideChatApprovalByThreadId[
        "side-approval-1"
      ],
    ).toBeUndefined();
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "parent-1"),
    ).toBe("idle");
    expect(countUnreadAttentionThreads(useThreadActivityStore.getState())).toBe(
      1,
    );
  });

  test("discovers newly created background running threads immediately and avoids redundant refreshes once cached", async () => {
    const activityChannel = createEventChannel<ThreadActivityEvent>();
    const clickChannel = createEventChannel<NotificationClickedEvent>();
    const discovered: ThreadActivityEvent[] = [];
    const settled: ThreadActivityEvent[] = [];

    installTestTransports({
      shell: {
        subscribeThreadActivity: activityChannel.subscribe,
        subscribeNotificationClicked: clickChannel.subscribe,
        requestUnfocusedAttention: async () => true,
      },
    });

    let cachedThreads: Thread[] = [
      makeThread("t-existing", "ws-1", "Existing"),
    ];
    useNavigationStore.getState().selectThread("t-existing", "ws-1");

    disposeCoordinator = startThreadActivityCoordinator({
      getCachedThreads: () => cachedThreads,
      onBackgroundThreadDiscovered: (event) => discovered.push(event),
      onBackgroundThreadSettled: (event) => settled.push(event),
    });
    await Promise.resolve();

    // Unknown side-chat thread must never trigger primary sidebar discovery.
    activityChannel.emit(
      makeActivityEvent("side-unknown-1", {
        workspaceId: "ws-1",
        sideChatParentThreadId: "t-existing",
        status: "running",
      }),
    );
    expect(discovered).toHaveLength(0);
    expect(settled).toHaveLength(0);

    // Newly created standalone scheduled thread emits running before it exists in cached threads.
    activityChannel.emit(
      makeActivityEvent("t-scheduled-new", {
        workspaceId: "ws-1",
        status: "running",
      }),
    );
    expect(discovered.map((ev) => ev.threadId)).toEqual(["t-scheduled-new"]);
    expect(settled).toHaveLength(0);
    expect(
      resolveThreadLiveStatus(
        useThreadActivityStore.getState(),
        "t-scheduled-new",
      ),
    ).toBe("running");

    // Once the sidebar query cache includes the new thread, subsequent running updates do not re-trigger discovery.
    cachedThreads = [
      makeThread("t-scheduled-new", "ws-1", "Daily digest"),
      ...cachedThreads,
    ];
    activityChannel.emit(
      makeActivityEvent("t-scheduled-new", {
        workspaceId: "ws-1",
        status: "running",
        hasPendingInteraction: true,
      }),
    );
    expect(discovered).toHaveLength(1);
    expect(settled).toHaveLength(0);

    // Completion fires settled exactly once without duplicating discovery.
    activityChannel.emit(
      makeActivityEvent("t-scheduled-new", {
        workspaceId: "ws-1",
        status: "completed",
        hasPendingInteraction: false,
        completedAt: 1_700_000_005_000,
      }),
    );
    expect(discovered).toHaveLength(1);
    expect(settled.map((ev) => ev.threadId)).toEqual(["t-scheduled-new"]);
  });

  test("invalidates active React Query thread list immediately when a scheduled thread starts running without duplicating entries", async () => {
    const activityChannel = createEventChannel<ThreadActivityEvent>();
    const clickChannel = createEventChannel<NotificationClickedEvent>();

    installTestTransports({
      shell: {
        subscribeThreadActivity: activityChannel.subscribe,
        subscribeNotificationClicked: clickChannel.subscribe,
        requestUnfocusedAttention: async () => true,
      },
    });

    const existing = makeThread("t-existing", "ws-1", "Existing");
    const scheduled = makeThread("t-scheduled-1", "ws-1", "Nightly report");
    let serverThreads: Thread[] = [existing];
    let listCalls = 0;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const queryFn = async () => {
      listCalls += 1;
      return [...serverThreads];
    };
    const unsubscribeObserver = queryClient.getQueryCache().subscribe(() => {});
    await queryClient.fetchQuery({
      queryKey: THREADS_QUERY_KEY,
      queryFn,
      staleTime: 15_000,
    });
    expect(listCalls).toBe(1);

    const invalidateThreads = () => {
      void queryClient.invalidateQueries({
        queryKey: THREADS_QUERY_KEY,
        refetchType: "all",
      });
    };
    disposeCoordinator = startThreadActivityCoordinator({
      getCachedThreads: () =>
        queryClient.getQueryData<Thread[]>(THREADS_QUERY_KEY),
      onBackgroundThreadDiscovered: invalidateThreads,
      onBackgroundThreadSettled: invalidateThreads,
    });
    await Promise.resolve();

    // Backend persists the new standalone thread and emits running.
    serverThreads = [scheduled, existing];
    activityChannel.emit(
      makeActivityEvent("t-scheduled-1", {
        workspaceId: "ws-1",
        status: "running",
      }),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(listCalls).toBe(2);
    expect(
      queryClient.getQueryData<Thread[]>(THREADS_QUERY_KEY)?.map((t) => t.id),
    ).toEqual(["t-scheduled-1", "t-existing"]);

    // Subsequent running event while already cached does not trigger another refetch.
    activityChannel.emit(
      makeActivityEvent("t-scheduled-1", {
        workspaceId: "ws-1",
        status: "running",
        hasPendingInteraction: false,
      }),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(listCalls).toBe(2);

    // Completion refreshes cleanly with no duplicate entries.
    activityChannel.emit(
      makeActivityEvent("t-scheduled-1", {
        workspaceId: "ws-1",
        status: "completed",
        completedAt: 1_700_000_010_000,
      }),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(listCalls).toBe(3);
    expect(
      queryClient.getQueryData<Thread[]>(THREADS_QUERY_KEY)?.map((t) => t.id),
    ).toEqual(["t-scheduled-1", "t-existing"]);

    unsubscribeObserver();
    queryClient.clear();
  });
});
