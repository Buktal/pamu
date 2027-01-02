/**
 * Shared visibility- and host-wake-aware wall-clock tickers for relative timestamps and
 * cached quota/rate-limit countdowns across renderer features.
 * Maintains a single interval per cadence while at least one subscriber is mounted,
 * pauses while hidden, resyncs on visibility/focus resume, and immediately jumps on
 * host `pamu://host-wake` broadcasts without issuing any network or CLI requests.
 */

import { useSyncExternalStore } from "react";

/** Polling interval for refreshing minute-granularity relative timestamps. */
export const RELATIVE_TIME_TICK_INTERVAL_MS = 15_000;

/** Polling interval for refreshing cached quota and rate-limit reset countdowns. */
export const COUNTDOWN_TICK_INTERVAL_MS = 10_000;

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
  notifyWake: (wallTimeMs?: number) => void;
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

// Creates a reference-counted wall-clock store starting on first subscriber and waking on OS resume.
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

  const emitSnapshot = (nextNow: number): void => {
    if (nextNow === currentNowMs) return;
    currentNowMs = nextNow;
    for (const listener of listeners) {
      listener();
    }
  };

  const notify = (): void => {
    emitSnapshot(readNow());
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
    notifyWake: (wallTimeMs) => {
      const nextNow =
        typeof wallTimeMs === "number" && Number.isFinite(wallTimeMs)
          ? wallTimeMs
          : readNow();
      emitSnapshot(nextNow);
      if (listeners.size > 0 && !isHidden()) {
        startTimer();
      }
    },
  };
}

const sharedRelativeTimeClock = createRelativeTimeClock({
  intervalMs: RELATIVE_TIME_TICK_INTERVAL_MS,
});

const sharedCountdownClock = createRelativeTimeClock({
  intervalMs: COUNTDOWN_TICK_INTERVAL_MS,
});

const noopSubscribe = () => () => {};
const getDisabledSnapshot = () => 0;

// Broadcasts an OS sleep/wake clock jump to all shared local relative-time and countdown clocks.
export function notifyHostWake(wallTimeMs?: number): void {
  sharedRelativeTimeClock.notifyWake(wallTimeMs);
  sharedCountdownClock.notifyWake(wallTimeMs);
}

// Subscribes a React component to the shared visibility- and wake-aware relative-time clock.
export function useRelativeTimeNow(): number {
  return useSyncExternalStore(
    sharedRelativeTimeClock.subscribe,
    sharedRelativeTimeClock.getSnapshot,
    sharedRelativeTimeClock.getSnapshot,
  );
}

// Subscribes a React component to the shared 10-second wake-aware countdown clock when enabled.
export function useCountdownNow(enabled: boolean): number {
  return useSyncExternalStore(
    enabled ? sharedCountdownClock.subscribe : noopSubscribe,
    enabled ? sharedCountdownClock.getSnapshot : getDisabledSnapshot,
    getDisabledSnapshot,
  );
}
