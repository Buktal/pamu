/**
 * Shared clipboard copy hook with transient confirmation feedback and automatic unmount timer cleanup.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { writeClipboardText } from "./clipboard";

const COPY_FEEDBACK_DURATION_MS = 2000;

// Copies text to the system clipboard and exposes a short-lived copied flag with cleanup on unmount.
export function useCopyFeedback(
  durationMs = COPY_FEEDBACK_DURATION_MS,
): [boolean, (text: string) => Promise<boolean>] {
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
    async (text: string): Promise<boolean> => {
      const ok = await writeClipboardText(text);
      if (!ok) {
        setCopied(false);
        return false;
      }
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, durationMs);
      return true;
    },
    [durationMs],
  );

  return [copied, copy];
}
