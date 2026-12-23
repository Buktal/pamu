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
import i18n from "@/i18n";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import {
  type AppToastTone,
  appToast,
  type ThreadNotificationKind,
  useNavigationStore,
  useThreadActivityStore,
} from "@/state";

export interface ThreadActivityCoordinatorOptions {
  /** Returns currently known cached threads (e.g. from React Query `THREADS_QUERY_KEY`). */
  getCachedThreads?: () => readonly Thread[] | undefined;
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
    title: i18n.t("sidebar.newThreadFallbackTitle", { provider: "Pamu" }),
    workspaceId: hintWorkspaceId ?? null,
  };
}

// Switches main navigation to the target thread and clears its unread badge immediately.
function jumpToThread(
  threadId: string,
  workspaceId: string | null | undefined,
  getCachedThreads?: () => readonly Thread[] | undefined,
): void {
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

// Registers an async IPC listener disposer or disposes immediately if torn down before settlement.
export function attachAsyncSubscription(
  subscription: Promise<() => void>,
  isActive: () => boolean,
  asyncDisposers: Array<() => void>,
): void {
  void subscription.then(
    (dispose) => {
      if (isActive()) {
        asyncDisposers.push(dispose);
      } else {
        dispose();
      }
    },
    (error) => {
      console.warn("[pamu] failed to attach host subscription:", error);
    },
  );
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

// Starts the global thread activity & notification coordinator and returns an idempotent disposer.
export function startThreadActivityCoordinator(
  options: ThreadActivityCoordinatorOptions = {},
): () => void {
  let active = true;
  const isActive = () => active;
  const asyncDisposers: Array<() => void> = [];
  const { getCachedThreads, onBackgroundThreadSettled } = options;

  attachAsyncSubscription(
    subscribeThreadActivity((event) => {
      if (!active) return;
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
      if (event.status !== "running") {
        threadProjectionStore
          .getState()
          .clearActiveMutatingRoot(event.threadId);
      }
      if (
        event.status !== "running" &&
        (viewedThreadId !== event.threadId || event.status === "idle")
      ) {
        onBackgroundThreadSettled?.(event);
      }
    }),
    isActive,
    asyncDisposers,
  );

  attachAsyncSubscription(
    subscribeNotificationClicked((event: NotificationClickedEvent) => {
      if (!active) return;
      jumpToThread(event.threadId, event.workspaceId ?? null, getCachedThreads);
    }),
    isActive,
    asyncDisposers,
  );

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
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", handleWindowFocus);
    }
  };
}
