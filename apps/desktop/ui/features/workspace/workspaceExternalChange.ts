/**
 * Unified external-change signal subscription hub shared by workspace file synchronization
 * and Git status/branch synchronization. Combines window focus, Agent turn metadata transitions,
 * and an optional async backend watcher into one lifecycle-managed subscription with disposal guards.
 */

import { threadProjectionStore } from "@/agent/projection";
import { attachAsyncSubscriptionHandle } from "@/lib/asyncSubscription";

export type WorkspaceExternalChangeEvent<TWatcherPayload = void> =
  | { kind: "window-focus" }
  | { kind: "turn-metadata" }
  | { kind: "watcher"; payload: TWatcherPayload };

export interface WorkspaceExternalSignalSources<TWatcherPayload = void> {
  subscribeWindowFocus?: (listener: () => void) => () => void;
  subscribeTurnMetadata?: (listener: () => void) => () => void;
  subscribeWatcher?: (
    listener: (payload: TWatcherPayload) => void,
  ) => Promise<() => void>;
}

export interface WorkspaceExternalChangeSubscription {
  start: () => Promise<void>;
  dispose: () => void;
}

// Subscribes to browser/WebView window focus events safely across desktop and headless runtimes.
export function subscribeWindowFocus(listener: () => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  window.addEventListener("focus", listener);
  return () => window.removeEventListener("focus", listener);
}

// Subscribes to thread metadata/turn-terminal notifications from the shared projection store.
export function subscribeTurnMetadata(listener: () => void): () => void {
  return threadProjectionStore.getState().subscribeMetadataChanges(() => {
    listener();
  });
}

// Creates a lifecycle-managed subscription aggregating window focus, turn metadata, and backend watcher signals.
export function createWorkspaceExternalChangeSubscription<
  TWatcherPayload = void,
>(params: {
  sources?: WorkspaceExternalSignalSources<TWatcherPayload>;
  onSignal: (event: WorkspaceExternalChangeEvent<TWatcherPayload>) => void;
}): WorkspaceExternalChangeSubscription {
  const focusSource =
    params.sources?.subscribeWindowFocus ?? subscribeWindowFocus;
  const turnSource =
    params.sources?.subscribeTurnMetadata ?? subscribeTurnMetadata;
  const watcherSource = params.sources?.subscribeWatcher;

  let started = false;
  let disposed = false;
  let unlistenFocus: (() => void) | null = null;
  let unlistenTurn: (() => void) | null = null;
  let watcherHandle: ReturnType<typeof attachAsyncSubscriptionHandle> | null =
    null;

  // Delivers one external change signal only while the subscription remains active.
  const emit = (event: WorkspaceExternalChangeEvent<TWatcherPayload>) => {
    if (disposed) return;
    params.onSignal(event);
  };

  return {
    // Attaches focus, turn-metadata, and optional async watcher listeners with disposal race safety.
    start: async () => {
      if (disposed || started) return;
      started = true;

      unlistenFocus = focusSource(() => emit({ kind: "window-focus" }));
      unlistenTurn = turnSource(() => emit({ kind: "turn-metadata" }));

      if (!watcherSource) return;
      watcherHandle = attachAsyncSubscriptionHandle(
        (isActive) =>
          watcherSource((payload) => {
            if (!isActive()) return;
            emit({ kind: "watcher", payload });
          }),
        {
          onError: () => {
            // Ignore transient host watcher registration errors; focus and turn-metadata signals remain active.
          },
        },
      );
      await watcherHandle.ready;
    },

    // Releases every active listener idempotently and suppresses any late watcher callbacks.
    dispose: () => {
      if (disposed) return;
      disposed = true;
      watcherHandle?.dispose();
      watcherHandle = null;
      unlistenFocus?.();
      unlistenFocus = null;
      unlistenTurn?.();
      unlistenTurn = null;
    },
  };
}
