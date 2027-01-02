/**
 * One-way desktop host synchronization for OS unread badges, dynamic main window titles,
 * and `pamu://host-wake` local clock refreshes (strictly zero background network/CLI polling).
 */

import type { Thread, Workspace } from "@pamu/contracts";
import { useEffect, useRef } from "react";
import {
  setUnreadBadge,
  setWindowTitle,
  subscribeHostWake,
} from "@/agent/shell";
import { attachAsyncSubscription } from "@/lib/asyncSubscription";
import { notifyHostWake } from "@/lib/clock";
import {
  countUnreadAttentionThreads,
  type ShellView,
  useThreadActivityStore,
} from "@/state";

export interface WindowTitleContextParams {
  activeView: ShellView;
  showOnboarding: boolean;
  activeThread: Pick<Thread, "title"> | null;
  activeWorkspace: Pick<Workspace, "name"> | null;
}

// Resolves the dynamic window title context segment (`null` falls back to bare `Pamu`).
export function resolveWindowTitleContext(
  params: WindowTitleContextParams,
): string | null {
  const { activeView, showOnboarding, activeThread, activeWorkspace } = params;
  if (showOnboarding || activeView !== "home" || !activeThread) {
    return null;
  }
  const threadTitle = activeThread.title?.trim();
  if (threadTitle) {
    return threadTitle;
  }
  const workspaceName = activeWorkspace?.name.trim();
  return workspaceName || null;
}

// Synchronizes unique pending-approval and unread thread counts one-way to the desktop host badge.
export function subscribeUnreadBadgeSync(): () => void {
  let active = true;
  let lastSentCount: number | null = null;

  const syncCount = (count: number): void => {
    if (!active || count === lastSentCount) return;
    lastSentCount = count;
    void setUnreadBadge(count).catch(() => {});
  };

  syncCount(countUnreadAttentionThreads(useThreadActivityStore.getState()));

  const unsubscribe = useThreadActivityStore.subscribe((state) => {
    syncCount(countUnreadAttentionThreads(state));
  });

  return () => {
    active = false;
    unsubscribe();
  };
}

// Synchronizes the active dynamic window title context one-way to the desktop host whenever it changes.
export function useWindowTitleSync(contextTitle: string | null): void {
  const lastSentRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    if (lastSentRef.current === contextTitle) return;
    lastSentRef.current = contextTitle;
    void setWindowTitle(contextTitle).catch(() => {});
  }, [contextTitle]);
}

// Subscribes to `pamu://host-wake` and locally refreshes relative timestamps and cached quota countdowns.
export function subscribeHostWakeClockSync(): () => void {
  return attachAsyncSubscription((isActive) =>
    subscribeHostWake((event) => {
      if (!isActive()) return;
      notifyHostWake(event.wallTimeMs);
    }),
  );
}
