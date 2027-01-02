/**
 * App-shell coordinator consuming the runtime-wide lightweight thread activity broadcast,
 * OS notification click activations, and hydrated projection snapshots to keep sidebar indicators,
 * unfocused OS notifications, and focused non-blocking jump prompts synchronized after switching away.
 */

import type {
  NotificationClickedEvent,
  Thread,
  ThreadActivityEvent,
} from "@pamu/contracts";
import { threadProjectionStore } from "@/agent/projection";
import {
  requestUnfocusedAttention,
  subscribeNotificationClicked,
  subscribeThreadActivity,
} from "@/agent/shell";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import i18n from "@/i18n";
import { attachAsyncSubscription } from "@/lib/asyncSubscription";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import {
  type AppToastTone,
  appToast,
  type ThreadNotificationKind,
  useLayoutStore,
  useNavigationStore,
  useThreadActivityStore,
} from "@/state";

export interface ThreadActivityCoordinatorOptions {
  /** Returns currently known cached threads (e.g. from React Query `THREADS_QUERY_KEY`). */
  getCachedThreads?: () => readonly Thread[] | undefined;
  /** Invoked when a primary thread missing from cached threads emits activity so sidebar lists refresh immediately. */
  onBackgroundThreadDiscovered?: (event: ThreadActivityEvent) => void;
  /** Invoked when a non-active thread settles or clears so sidebar thread lists can refresh. */
  onBackgroundThreadSettled?: (event: ThreadActivityEvent) => void;
}

interface ResolvedThreadSummary {
  title: string;
  workspaceId: string | null;
}

interface NotificationPresentation {
  title: string;
  body: string;
  critical: boolean;
  tone: AppToastTone;
}

const NOTIFICATION_COPY_SPEC: Record<
  ThreadNotificationKind,
  {
    titleKey:
      | "sidebar.notifyApprovalTitle"
      | "sidebar.notifyCompletedTitle"
      | "sidebar.notifyFailedTitle";
    bodyKey:
      | "sidebar.notifyApprovalBody"
      | "sidebar.notifyCompletedBody"
      | "sidebar.notifyFailedBody";
    critical: boolean;
    tone: AppToastTone;
  }
> = {
  approval: {
    titleKey: "sidebar.notifyApprovalTitle",
    bodyKey: "sidebar.notifyApprovalBody",
    critical: true,
    tone: "info",
  },
  completed: {
    titleKey: "sidebar.notifyCompletedTitle",
    bodyKey: "sidebar.notifyCompletedBody",
    critical: false,
    tone: "success",
  },
  failed: {
    titleKey: "sidebar.notifyFailedTitle",
    bodyKey: "sidebar.notifyFailedBody",
    critical: false,
    tone: "error",
  },
};

// Formats a thread title using persisted thread title or localized provider fallback.
function formatThreadLabel(thread: Pick<Thread, "title" | "provider">): string {
  return (
    thread.title ??
    i18n.t("sidebar.newThreadFallbackTitle", {
      provider: providerDisplayLabel(thread.provider.provider),
    })
  );
}

// Resolves localized title, body, urgency, and toast tone for one notification transition.
function resolveNotificationPresentation(
  kind: ThreadNotificationKind,
  threadTitle: string,
): NotificationPresentation {
  const spec = NOTIFICATION_COPY_SPEC[kind];
  return {
    title: i18n.t(spec.titleKey),
    body: i18n.t(spec.bodyKey, { title: threadTitle }),
    critical: spec.critical,
    tone: spec.tone,
  };
}

// Returns the currently viewed thread ID only while viewing Home workspace, or `null` in Settings/Home-empty.
function getViewedThreadId(): string | null {
  const nav = useNavigationStore.getState();
  return nav.activeView === "home" ? nav.activeThreadId : null;
}

// Returns whether the host desktop document currently holds input focus.
function isDocumentFocused(): boolean {
  return typeof document !== "undefined" ? document.hasFocus() : true;
}

// Resolves human-readable title and workspace ID from hydrated projections or cached thread summaries.
function resolveThreadSummary(
  threadId: string,
  hintWorkspaceId: string | null | undefined,
  getCachedThreads?: () => readonly Thread[] | undefined,
): ResolvedThreadSummary {
  const projected = threadProjectionStore.getState().projections[threadId];
  if (projected?.snapshot) {
    return {
      title: formatThreadLabel(projected.snapshot.thread),
      workspaceId:
        hintWorkspaceId ?? projected.snapshot.thread.workspaceId ?? null,
    };
  }
  const cached = getCachedThreads?.()?.find((item) => item.id === threadId);
  if (cached) {
    return {
      title: formatThreadLabel(cached),
      workspaceId: hintWorkspaceId ?? cached.workspaceId ?? null,
    };
  }
  return {
    title: i18n.t("thread.untitled"),
    workspaceId: hintWorkspaceId ?? null,
  };
}

// Resolves whether `threadId` belongs to a side chat via event payload, projection, or open tabs.
function resolveSideChatParentThreadId(
  threadId: string,
  explicitParentId?: string | null,
): string | null {
  return (
    explicitParentId ??
    threadProjectionStore.getState().projections[threadId]?.snapshot?.thread
      .sideChatParentThreadId ??
    useLayoutStore
      .getState()
      .sideChatTabs.find((tab) => tab.childThreadId === threadId)
      ?.parentThreadId ??
    null
  );
}

// Switches main navigation to the target thread (or parent thread + side-chat tab) and clears its unread badge.
function jumpToThread(
  threadId: string,
  workspaceId: string | null | undefined,
  getCachedThreads?: () => readonly Thread[] | undefined,
): void {
  const parentId = resolveSideChatParentThreadId(threadId);
  if (parentId !== null) {
    const parentResolved = resolveThreadSummary(
      parentId,
      null,
      getCachedThreads,
    );
    useNavigationStore
      .getState()
      .selectThread(parentId, parentResolved.workspaceId ?? undefined);
    const matchingTab = useLayoutStore
      .getState()
      .sideChatTabs.find((tab) => tab.childThreadId === threadId);
    useLayoutStore.getState().openSideChatTab({
      parentThreadId: parentId,
      childThreadId: threadId,
      title:
        matchingTab?.title ??
        resolveThreadSummary(threadId, workspaceId, getCachedThreads).title,
    });
    return;
  }
  const resolved = resolveThreadSummary(
    threadId,
    workspaceId,
    getCachedThreads,
  );
  useNavigationStore
    .getState()
    .selectThread(threadId, resolved.workspaceId ?? undefined);
  useThreadActivityStore.getState().markThreadViewed(threadId);
}

// Emits a single non-blocking toast with an explicit jump-to-thread action.
function emitJumpToast(
  presentation: NotificationPresentation,
  onJump: () => void,
): void {
  appToast[presentation.tone](presentation.body, {
    action: {
      label: i18n.t("sidebar.notifyJumpAction"),
      onClick: onJump,
    },
  });
}

// Dispatches OS attention when unfocused (falling back to toast if native window stayed focused) or an in-app toast.
function dispatchTransitionNotice(params: {
  kind: ThreadNotificationKind;
  threadId: string;
  hintWorkspaceId: string | null;
  viewedThreadId: string | null;
  focused: boolean;
  isActive: () => boolean;
  getCachedThreads?: () => readonly Thread[] | undefined;
}): void {
  const {
    kind,
    threadId,
    hintWorkspaceId,
    viewedThreadId,
    focused,
    isActive,
    getCachedThreads,
  } = params;
  const resolved = resolveThreadSummary(
    threadId,
    hintWorkspaceId,
    getCachedThreads,
  );
  const presentation = resolveNotificationPresentation(kind, resolved.title);
  const onJump = () =>
    jumpToThread(threadId, resolved.workspaceId, getCachedThreads);

  if (!focused) {
    void requestUnfocusedAttention(presentation.critical, {
      title: presentation.title,
      body: presentation.body,
      threadId,
      workspaceId: resolved.workspaceId ?? undefined,
    }).then(
      (sent) => {
        // If the OS window is still focused despite `!document.hasFocus()`, fall back to in-app toast.
        if (isActive() && sent === false && viewedThreadId !== threadId) {
          emitJumpToast(presentation, onJump);
        }
      },
      (error) => {
        console.warn("[pamu] failed to request unfocused attention:", error);
      },
    );
    return;
  }
  if (viewedThreadId !== threadId) {
    emitJumpToast(presentation, onJump);
  }
}

// Returns whether the side-chat child thread is currently visible as the active right-pane tab.
function isSideChatTabActivelyViewed(threadId: string): boolean {
  const layout = useLayoutStore.getState();
  return (
    layout.sidePaneOpen &&
    layout.sideChatTabs.some(
      (tab) =>
        tab.childThreadId === threadId &&
        tab.tabId === layout.activeSidePaneTabId,
    )
  );
}

// Reconciles a side-chat approval edge by mapping child -> parent attention without polluting primary unread outcomes.
function handleSideChatApprovalState(params: {
  threadId: string;
  parentThreadId: string;
  hasPending: boolean;
  isIdle: boolean;
  hintWorkspaceId: string | null;
  focused: boolean;
  isActive: () => boolean;
  getCachedThreads?: () => readonly Thread[] | undefined;
}): void {
  const activity = useThreadActivityStore.getState();
  if (params.isIdle) {
    activity.clearThreadActivity(params.threadId);
    return;
  }
  const { notify } = activity.syncSideChatApproval(
    params.threadId,
    params.hasPending,
    params.parentThreadId,
  );
  const tabVisible = isSideChatTabActivelyViewed(params.threadId);
  if (notify === "approval" && (!params.focused || !tabVisible)) {
    dispatchTransitionNotice({
      kind: "approval",
      threadId: params.threadId,
      hintWorkspaceId: params.hintWorkspaceId,
      viewedThreadId: tabVisible ? params.threadId : getViewedThreadId(),
      focused: params.focused,
      isActive: params.isActive,
      getCachedThreads: params.getCachedThreads,
    });
  }
}

// Clears staged attachment files for any closed side-chat tabs (both draft and bound scopes).
function cleanupClosedSideChatAttachments(
  nextTabs: ReturnType<typeof useLayoutStore.getState>["sideChatTabs"],
  prevTabs: ReturnType<typeof useLayoutStore.getState>["sideChatTabs"],
): void {
  if (prevTabs === nextTabs || prevTabs.length === 0) return;
  const remaining = new Set(nextTabs.map((tab) => tab.tabId));
  const attachments = useComposerAttachmentStore.getState();
  for (const tab of prevTabs) {
    if (remaining.has(tab.tabId)) continue;
    if ((attachments.scopes[tab.tabId]?.length ?? 0) > 0) {
      attachments.clearScope(tab.tabId, { cancelRemote: true });
    }
    if (
      tab.childThreadId &&
      (attachments.scopes[tab.childThreadId]?.length ?? 0) > 0
    ) {
      attachments.clearScope(tab.childThreadId, { cancelRemote: true });
    }
  }
}

// Reconciles newly updated projection snapshots into activity tracking without re-arming stale cached snapshots.
function syncProjectionSnapshotTransitions(
  next: ReturnType<typeof threadProjectionStore.getState>,
  prev: ReturnType<typeof threadProjectionStore.getState>,
  isActive: () => boolean,
  getCachedThreads?: () => readonly Thread[] | undefined,
): void {
  const viewedThreadId = getViewedThreadId();
  const focused = isDocumentFocused();
  const activity = useThreadActivityStore.getState();
  for (const [threadId, entry] of Object.entries(next.projections)) {
    const prevEntry = prev.projections[threadId];
    // Skip unchanged cached snapshots (e.g. `{ status: "connecting" }` carrying a stale snapshot).
    if (!entry.snapshot || entry.snapshot === prevEntry?.snapshot) continue;
    const parentThreadId = resolveSideChatParentThreadId(
      threadId,
      entry.snapshot.thread.sideChatParentThreadId,
    );
    if (parentThreadId !== null) {
      handleSideChatApprovalState({
        threadId,
        parentThreadId,
        hasPending: entry.snapshot.requests.length > 0,
        isIdle: false,
        hintWorkspaceId: entry.snapshot.thread.workspaceId ?? null,
        focused,
        isActive,
        getCachedThreads,
      });
      continue;
    }
    const { notify } = activity.syncProjectionSnapshot(
      threadId,
      entry.snapshot,
      viewedThreadId,
      focused,
    );
    if (notify) {
      dispatchTransitionNotice({
        kind: notify,
        threadId,
        hintWorkspaceId: entry.snapshot.thread.workspaceId ?? null,
        viewedThreadId,
        focused,
        isActive,
        getCachedThreads,
      });
    }
  }
}

// Reconciles one global thread activity event into store indicators, transition notices, and sidebar refresh callbacks.
function handleThreadActivityEvent(params: {
  event: ThreadActivityEvent;
  isActive: () => boolean;
  getCachedThreads?: () => readonly Thread[] | undefined;
  onBackgroundThreadDiscovered?: (event: ThreadActivityEvent) => void;
  onBackgroundThreadSettled?: (event: ThreadActivityEvent) => void;
}): void {
  const {
    event,
    isActive,
    getCachedThreads,
    onBackgroundThreadDiscovered,
    onBackgroundThreadSettled,
  } = params;
  const parentThreadId = resolveSideChatParentThreadId(
    event.threadId,
    event.sideChatParentThreadId,
  );
  if (parentThreadId !== null) {
    handleSideChatApprovalState({
      threadId: event.threadId,
      parentThreadId,
      hasPending: event.hasPendingInteraction,
      isIdle: event.status === "idle",
      hintWorkspaceId: event.workspaceId ?? null,
      focused: isDocumentFocused(),
      isActive,
      getCachedThreads,
    });
    return;
  }
  const viewedThreadId = getViewedThreadId();
  const focused = isDocumentFocused();
  const { notify } = useThreadActivityStore
    .getState()
    .applyThreadActivityEvent(event, viewedThreadId, focused);
  if (notify) {
    dispatchTransitionNotice({
      kind: notify,
      threadId: event.threadId,
      hintWorkspaceId: event.workspaceId ?? null,
      viewedThreadId,
      focused,
      isActive,
      getCachedThreads,
    });
  }
  const cachedThreads = getCachedThreads?.();
  const isUnknownCachedThread =
    cachedThreads !== undefined &&
    !cachedThreads.some((thread) => thread.id === event.threadId);
  if (
    event.status !== "running" &&
    (viewedThreadId !== event.threadId || event.status === "idle")
  ) {
    onBackgroundThreadSettled?.(event);
  } else if (isUnknownCachedThread) {
    onBackgroundThreadDiscovered?.(event);
  }
}

// Starts the global thread activity & notification coordinator and returns an idempotent disposer.
export function startThreadActivityCoordinator(
  options: ThreadActivityCoordinatorOptions = {},
): () => void {
  let active = true;
  const isActive = () => active;
  const {
    getCachedThreads,
    onBackgroundThreadDiscovered,
    onBackgroundThreadSettled,
  } = options;
  const asyncDisposers: Array<() => void> = [
    attachAsyncSubscription((isSubActive) =>
      subscribeThreadActivity((event) => {
        if (!isSubActive()) return;
        handleThreadActivityEvent({
          event,
          isActive,
          getCachedThreads,
          onBackgroundThreadDiscovered,
          onBackgroundThreadSettled,
        });
      }),
    ),
    attachAsyncSubscription((isSubActive) =>
      subscribeNotificationClicked((event: NotificationClickedEvent) => {
        if (!isSubActive()) return;
        jumpToThread(
          event.threadId,
          event.workspaceId ?? null,
          getCachedThreads,
        );
      }),
    ),
  ];

  const stopProjectionSync = threadProjectionStore.subscribe((next, prev) =>
    syncProjectionSnapshotTransitions(next, prev, isActive, getCachedThreads),
  );

  const stopUnreadClear = useNavigationStore.subscribe((next) => {
    if (
      next.activeView === "home" &&
      next.activeThreadId &&
      isDocumentFocused()
    ) {
      useThreadActivityStore.getState().markThreadViewed(next.activeThreadId);
    }
  });

  const stopSideChatTabCleanup = useLayoutStore.subscribe((next, prev) =>
    cleanupClosedSideChatAttachments(next.sideChatTabs, prev.sideChatTabs),
  );

  const handleWindowFocus = () => {
    const viewedThreadId = getViewedThreadId();
    if (viewedThreadId) {
      useThreadActivityStore.getState().markThreadViewed(viewedThreadId);
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("focus", handleWindowFocus);
  }

  return () => {
    active = false;
    for (const dispose of asyncDisposers) dispose();
    stopProjectionSync();
    stopUnreadClear();
    stopSideChatTabCleanup();
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", handleWindowFocus);
    }
  };
}
