/**
 * Batches renderer output acknowledgements for Tauri terminal IPC channels.
 * Flushes immediately once >= 32 KiB accumulate or after one short frame timer so healthy
 * WebViews incur minimal IPC overhead while stalled WebViews trip Rust's 256 KiB resync cap.
 */

export const TERMINAL_ACK_BATCH_BYTES = 32 * 1024;
export const TERMINAL_ACK_FLUSH_DELAY_MS = 16;

export interface TerminalAckTimerDriver {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export interface TerminalAckBatcher {
  recordOutput(utf8Bytes: number): void;
  reset(): void;
  dispose(): void;
}

const defaultAckTimers: TerminalAckTimerDriver = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

// Creates a batching acknowledgement controller invoking `sendAck` on >= 32 KiB thresholds or short flush timers.
export function createTerminalAckBatcher(options: {
  sendAck: (ackedBytes: number) => void;
  batchBytes?: number;
  flushDelayMs?: number;
  timers?: TerminalAckTimerDriver;
}): TerminalAckBatcher {
  const batchBytes = options.batchBytes ?? TERMINAL_ACK_BATCH_BYTES;
  const flushDelayMs = options.flushDelayMs ?? TERMINAL_ACK_FLUSH_DELAY_MS;
  const timers = options.timers ?? defaultAckTimers;

  let pendingBytes = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  // Cancels any pending deferred ack timer without emitting an IPC call.
  const clearTimer = (): void => {
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
  };

  // Emits all accumulated output bytes in one batch if any remain pending.
  const flush = (): void => {
    clearTimer();
    if (disposed || pendingBytes <= 0) {
      pendingBytes = 0;
      return;
    }
    const bytes = pendingBytes;
    pendingBytes = 0;
    options.sendAck(bytes);
  };

  return {
    recordOutput(utf8Bytes: number): void {
      if (disposed || utf8Bytes <= 0) return;
      pendingBytes += utf8Bytes;
      if (pendingBytes >= batchBytes) {
        flush();
        return;
      }
      if (timer === null) {
        timer = timers.setTimeout(flush, flushDelayMs);
      }
    },

    reset(): void {
      clearTimer();
      pendingBytes = 0;
    },

    dispose(): void {
      disposed = true;
      clearTimer();
      pendingBytes = 0;
    },
  };
}
