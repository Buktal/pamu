/**
 * Shared visibility-aware wall-clock ticker for sidebar relative timestamps.
 * Maintains a single interval while at least one subscriber is mounted, pauses while hidden,
 * and resyncs immediately when the document becomes visible or the window regains focus.
 */

import { useSyncExternalStore } from "react";
import type { ThreadLiveStatus } from "@/state";

/** Polling interval for refreshing minute-granularity sidebar relative timestamps. */
export const RELATIVE_TIME_TICK_INTERVAL_MS = 15_000;

export interface RelativeTimeClockOptions {
  /** Tick interval in milliseconds. Defaults to `RELATIVE_TIME_TICK_INTERVAL_MS`. */
  intervalMs?: number;
  /** Clock reader returning epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  /** Returns whether the host document is currently hidden. */
  isHidden?: () => boolean;
  /** Registers visibility/focus resume listeners and returns a single cleanup disposer. */
  attachResumeListeners?: (onResume: () => void) => () => void;
}

export interface RelativeTimeClock {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
}

// Attaches document visibilitychange and window focus listeners when running in a browser host.
function attachBrowserResumeListeners(onResume: () => void): () => void {
  const cleanups: Array<() => void> = [];
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onResume);
    cleanups.push(() =>
      document.removeEventListener("visibilitychange", onResume),
    );
  }
  if (typeof window !== "undefined") {
    window.addEventListener("focus", onResume);
    cleanups.push(() => window.removeEventListener("focus", onResume));
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

// Creates a reference-counted wall-clock store that starts on first subscriber and tears down on last unsubscribe.
export function createRelativeTimeClock(
  options: RelativeTimeClockOptions = {},
): RelativeTimeClock {
  const intervalMs = options.intervalMs ?? RELATIVE_TIME_TICK_INTERVAL_MS;
  const readNow = options.now ?? Date.now;
  const isHidden =
    options.isHidden ??
    (() => (typeof document !== "undefined" ? document.hidden : false));
  const attachResumeListeners =
    options.attachResumeListeners ?? attachBrowserResumeListeners;

  const listeners = new Set<() => void>();
  let currentNowMs = readNow();
  let timer: ReturnType<typeof setInterval> | null = null;
  let detachResume: (() => void) | null = null;

  const notify = (): void => {
    const nextNow = readNow();
    if (nextNow === currentNowMs) return;
    currentNowMs = nextNow;
    for (const listener of listeners) {
      listener();
    }
  };

  const stopTimer = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const startTimer = (): void => {
    if (timer !== null || isHidden()) return;
    timer = setInterval(notify, intervalMs);
  };

  const handleResume = (): void => {
    if (isHidden()) {
      stopTimer();
      return;
    }
    notify();
    startTimer();
  };

  const start = (): void => {
    currentNowMs = readNow();
    detachResume = attachResumeListeners(handleResume);
    startTimer();
  };

  const stop = (): void => {
    stopTimer();
    if (detachResume !== null) {
      detachResume();
      detachResume = null;
    }
  };

  return {
    subscribe: (listener) => {
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty) start();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop();
      };
    },
    getSnapshot: () => (listeners.size > 0 ? currentNowMs : readNow()),
  };
}

const sharedRelativeTimeClock = createRelativeTimeClock();

// Subscribes a React component to the shared visibility-aware relative-time clock.
export function useRelativeTimeNow(): number {
  return useSyncExternalStore(
    sharedRelativeTimeClock.subscribe,
    sharedRelativeTimeClock.getSnapshot,
    sharedRelativeTimeClock.getSnapshot,
  );
}

// Resolves the effective timestamp rendered for a sidebar thread row, keeping actively running sessions fresh.
export function resolveSidebarThreadTimestamp(
  updatedAt: number,
  liveStatus: ThreadLiveStatus,
  nowMs: number,
): number {
  if (liveStatus === "running") {
    return Math.max(updatedAt, nowMs);
  }
  return updatedAt;
}
