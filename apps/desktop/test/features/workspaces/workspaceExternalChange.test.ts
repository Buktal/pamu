/**
 * Unit tests for the unified external-change signal hub (`workspaceExternalChange.ts`).
 * Verifies window focus, turn metadata, and async backend watcher aggregation,
 * idempotent disposal, and race-safe cleanup when disposed before watcher registration settles.
 */

import { describe, expect, test } from "bun:test";
import {
  createWorkspaceExternalChangeSubscription,
  type WorkspaceExternalChangeEvent,
} from "@/features/workspaces/workspaceExternalChange";

describe("workspaceExternalChange", () => {
  test("aggregates focus, turn-metadata, and watcher signals and releases all listeners on dispose", async () => {
    const handlers: {
      focus: (() => void) | null;
      turn: (() => void) | null;
      watcher: ((payload: { id: string }) => void) | null;
    } = { focus: null, turn: null, watcher: null };
    let disposedFocus = false;
    let disposedTurn = false;
    let disposedWatcher = false;

    const received: WorkspaceExternalChangeEvent<{ id: string }>[] = [];
    const subscription = createWorkspaceExternalChangeSubscription<{
      id: string;
    }>({
      sources: {
        subscribeWindowFocus: (listener) => {
          handlers.focus = listener;
          return () => {
            disposedFocus = true;
            handlers.focus = null;
          };
        },
        subscribeTurnMetadata: (listener) => {
          handlers.turn = listener;
          return () => {
            disposedTurn = true;
            handlers.turn = null;
          };
        },
        subscribeWatcher: async (listener) => {
          handlers.watcher = listener;
          return () => {
            disposedWatcher = true;
            handlers.watcher = null;
          };
        },
      },
      onSignal: (event) => received.push(event),
    });

    await subscription.start();
    // Starting twice is a safe no-op.
    await subscription.start();

    handlers.focus?.();
    handlers.turn?.();
    handlers.watcher?.({ id: "ws-1" });

    expect(received).toEqual([
      { kind: "window-focus" },
      { kind: "turn-metadata" },
      { kind: "watcher", payload: { id: "ws-1" } },
    ]);

    subscription.dispose();
    subscription.dispose();
    expect(disposedFocus).toBe(true);
    expect(disposedTurn).toBe(true);
    expect(disposedWatcher).toBe(true);
  });

  test("immediately disposes a late-resolving watcher when disposed mid-start", async () => {
    let resolveWatcher!: (dispose: () => void) => void;
    const holder: { listener: ((payload: string) => void) | null } = {
      listener: null,
    };
    let lateDisposed = false;
    const received: WorkspaceExternalChangeEvent<string>[] = [];

    const subscription = createWorkspaceExternalChangeSubscription<string>({
      sources: {
        subscribeWindowFocus: () => () => {},
        subscribeTurnMetadata: () => () => {},
        subscribeWatcher: (listener) => {
          holder.listener = listener;
          return new Promise<() => void>((resolve) => {
            resolveWatcher = resolve;
          });
        },
      },
      onSignal: (event) => received.push(event),
    });

    const startPromise = subscription.start();
    subscription.dispose();

    resolveWatcher(() => {
      lateDisposed = true;
    });
    await startPromise;

    expect(lateDisposed).toBe(true);
    holder.listener?.("stale");
    expect(received).toHaveLength(0);
  });
});
