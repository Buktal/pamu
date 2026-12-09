/**
 * Unit tests for Tauri terminal output ack batching: verifies immediate >= 32 KiB flushes,
 * short timer coalescing for small chunks, reset on resync/close, and silence after dispose.
 */
import { describe, expect, test } from "bun:test";
import {
  createTerminalAckBatcher,
  TERMINAL_ACK_BATCH_BYTES,
} from "@/agent/tauri/runtime/terminalAckBatcher";
import { createManualAckTimers } from "../../../support/fakeTauriBridge";

describe("createTerminalAckBatcher", () => {
  test("coalesces small output chunks onto one timer and flushes immediately once >= 32 KiB accumulate", () => {
    const timers = createManualAckTimers();
    const sent: number[] = [];
    const batcher = createTerminalAckBatcher({
      sendAck: (bytes) => sent.push(bytes),
      timers: timers.driver,
    });

    // Small chunks arm a single deferred timer.
    batcher.recordOutput(100);
    batcher.recordOutput(250);
    expect(sent).toEqual([]);
    expect(timers.pendingCount).toBe(1);

    timers.fireAll();
    expect(sent).toEqual([350]);
    expect(timers.pendingCount).toBe(0);

    // Crossing the 32 KiB threshold flushes synchronously without waiting for the timer.
    batcher.recordOutput(TERMINAL_ACK_BATCH_BYTES - 10);
    expect(sent).toEqual([350]);
    expect(timers.pendingCount).toBe(1);

    batcher.recordOutput(10);
    expect(sent).toEqual([350, TERMINAL_ACK_BATCH_BYTES]);
    expect(timers.pendingCount).toBe(0);

    // Reset drops queued bytes cleanly (used on `resyncRequired` / `closed`).
    batcher.recordOutput(512);
    batcher.reset();
    timers.fireAll();
    expect(sent).toEqual([350, TERMINAL_ACK_BATCH_BYTES]);

    // Dispose suppresses all future acks.
    batcher.dispose();
    batcher.recordOutput(TERMINAL_ACK_BATCH_BYTES);
    timers.fireAll();
    expect(sent).toEqual([350, TERMINAL_ACK_BATCH_BYTES]);
  });
});
