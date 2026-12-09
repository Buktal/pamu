/**
 * Shared clipboard copy hook with transient confirmation feedback and automatic unmount timer cleanup.
 */
import { useCallback, useEffect, useRef, useState } from "react";

const COPY_FEEDBACK_DURATION_MS = 2000;

// Copies text to the system clipboard and exposes a short-lived copied flag with cleanup on unmount.
export function useCopyFeedback(
  durationMs = COPY_FEEDBACK_DURATION_MS,
): [boolean, (text: string) => Promise<void>] {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );

  const copy = useCallback(
    async (text: string) => {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        setCopied(false);
        return;
      }
      try {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
          setCopied(false);
          timerRef.current = null;
        }, durationMs);
      } catch {
        setCopied(false);
      }
    },
    [durationMs],
  );

  return [copied, copy];
}
