/**
 * Two-slot playback queue hook for live rolling summary transitions.
 * Coalesces trailing updates sharing the same key, caps pending items to two slots,
 * preserves the latest target across A -> B -> A oscillations, and skips stale frames on timer drift.
 */

import { type ReactNode, useEffect, useRef, useState } from "react";

export const SUMMARY_ROLL_TRANSITION_MS = 300;
const SUMMARY_ROLL_HOLD_MS = 500;
const SUMMARY_ROLL_TOTAL_MS = SUMMARY_ROLL_TRANSITION_MS + SUMMARY_ROLL_HOLD_MS;

const SUMMARY_ROLL_TIMER_DRIFT_SKIP_MS = 250;

export interface SummaryContentSnapshot {
  key: string;
  primaryText: ReactNode;
}

// Reads a monotonic millisecond timestamp for timer-drift detection.
function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

// Enqueues a live summary snapshot into the bounded two-slot pending queue without losing the latest target.
export function enqueueQueuedSummary<T extends { key: string }>(
  queue: readonly T[],
  snapshot: T,
): T[] {
  if (queue.length === 0) {
    return [snapshot];
  }
  const last = queue[queue.length - 1];
  if (last && last.key === snapshot.key) {
    return [...queue.slice(0, -1), snapshot];
  }
  const head = queue[0];
  if (!head || head.key === snapshot.key) {
    return [snapshot];
  }
  return [head, snapshot];
}

// Drops stale intermediate queued entries when main-thread lag delays promotion past the drift threshold.
export function resolveQueuedSummaryPlaybackQueue<T>(
  queued: readonly T[],
  timerDriftMs: number,
): T[] {
  if (timerDriftMs > SUMMARY_ROLL_TIMER_DRIFT_SKIP_MS && queued.length > 1) {
    return queued.slice(-1);
  }
  return [...queued];
}

// Drives paced vertical summary swaps using a bounded two-slot pending queue with drift skipping.
export function useQueuedSummaryPlayback(
  content: SummaryContentSnapshot,
): SummaryContentSnapshot {
  const [playback, setPlayback] = useState(() => ({
    displayed: content,
    hasPending: false,
  }));
  const displayedRef = useRef(content);
  const queueRef = useRef<SummaryContentSnapshot[]>([]);
  const timerRef = useRef<number | null>(null);
  const animatingRef = useRef(false);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const promote = (snapshot: SummaryContentSnapshot) => {
      displayedRef.current = snapshot;
      const hasPending = queueRef.current.length > 0;
      setPlayback({ displayed: snapshot, hasPending });
      animatingRef.current = true;
      clearTimer();
      const expectedAt = nowMs() + SUMMARY_ROLL_TOTAL_MS;
      timerRef.current = window.setTimeout(() => {
        animatingRef.current = false;
        timerRef.current = null;
        const nextQueue = resolveQueuedSummaryPlaybackQueue(
          queueRef.current,
          nowMs() - expectedAt,
        );
        const [nextItem, ...rest] = nextQueue;
        if (!nextItem) {
          queueRef.current = [];
          setPlayback((prev) =>
            prev.hasPending ? { ...prev, hasPending: false } : prev,
          );
          return;
        }
        queueRef.current = rest;
        promote(nextItem);
      }, SUMMARY_ROLL_TOTAL_MS);
    };

    if (
      queueRef.current.length === 0 &&
      displayedRef.current.key === content.key
    ) {
      // Keep the latest committed snapshot for the active key without scheduling a redundant roll.
      displayedRef.current = content;
      return;
    }

    if (animatingRef.current || queueRef.current.length > 0) {
      queueRef.current = enqueueQueuedSummary(queueRef.current, content);
      const latestDisplayed = displayedRef.current;
      setPlayback((prev) =>
        prev.hasPending && prev.displayed === latestDisplayed
          ? prev
          : { displayed: latestDisplayed, hasPending: true },
      );
      return;
    }

    promote(content);
  }, [content]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  return !playback.hasPending && content.key === playback.displayed.key
    ? content
    : playback.displayed;
}
