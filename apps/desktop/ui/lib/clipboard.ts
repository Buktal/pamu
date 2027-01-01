/**
 * Shared system clipboard write helper, lifecycle-guarded copy feedback controller,
 * and React hook with unmount protection against late clipboard promises or leaked timers.
 */
import { useCallback, useEffect, useRef, useState } from "react";

const COPY_FEEDBACK_DURATION_MS = 2000;

export interface CopyFeedbackControllerOptions {
  durationMs?: number;
  writeText?: (text: string) => Promise<boolean>;
  onCopiedChange: (copied: boolean) => void;
  scheduleReset?: (callback: () => void, ms: number) => () => void;
}

export interface CopyFeedbackController {
  copy: (text: string) => Promise<boolean>;
  dispose: () => void;
}

// Writes plain text to the system clipboard and returns whether the write succeeded.
export async function writeClipboardText(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// Schedules a browser/runtime timeout and returns a single cancellation disposer.
function defaultScheduleReset(callback: () => void, ms: number): () => void {
  const id = globalThis.setTimeout(callback, ms);
  return () => globalThis.clearTimeout(id);
}

// Creates a lifecycle-guarded copy feedback controller that ignores post-dispose resolutions and clears timers.
export function createCopyFeedbackController(
  options: CopyFeedbackControllerOptions,
): CopyFeedbackController {
  const durationMs = options.durationMs ?? COPY_FEEDBACK_DURATION_MS;
  const writeText = options.writeText ?? writeClipboardText;
  const scheduleReset = options.scheduleReset ?? defaultScheduleReset;

  let disposed = false;
  let cancelTimer: (() => void) | null = null;

  const clearPendingTimer = () => {
    if (cancelTimer !== null) {
      cancelTimer();
      cancelTimer = null;
    }
  };

  return {
    copy: async (text: string): Promise<boolean> => {
      const ok = await writeText(text);
      if (disposed) return false;
      if (!ok) {
        clearPendingTimer();
        options.onCopiedChange(false);
        return false;
      }
      options.onCopiedChange(true);
      clearPendingTimer();
      cancelTimer = scheduleReset(() => {
        cancelTimer = null;
        if (!disposed) {
          options.onCopiedChange(false);
        }
      }, durationMs);
      return true;
    },
    dispose: () => {
      disposed = true;
      clearPendingTimer();
    },
  };
}

// Copies text to the system clipboard (or custom async writer) with short-lived unmount-safe feedback.
export function useCopyFeedback(
  durationMs = COPY_FEEDBACK_DURATION_MS,
  writeText?: (text: string) => Promise<boolean>,
): [boolean, (text?: string) => Promise<boolean>] {
  const [copied, setCopied] = useState(false);
  const controllerRef = useRef<CopyFeedbackController | null>(null);
  const writeTextRef = useRef(writeText);
  writeTextRef.current = writeText;

  useEffect(() => {
    const controller = createCopyFeedbackController({
      durationMs,
      writeText: (text) => (writeTextRef.current ?? writeClipboardText)(text),
      onCopiedChange: setCopied,
    });
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [durationMs]);

  const copy = useCallback(async (text = ""): Promise<boolean> => {
    const active = controllerRef.current;
    if (!active) return false;
    return active.copy(text);
  }, []);

  return [copied, copy];
}
