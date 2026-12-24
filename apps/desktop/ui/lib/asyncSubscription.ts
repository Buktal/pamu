/**
 * Single shared helper attaching asynchronous event subscriptions with disposal-race safety,
 * idempotent teardown, post-dispose callback suppression, and consistent rejection handling.
 */

export interface AsyncSubscriptionOptions {
  /** Invoked if `subscribe` rejects while the subscription is still active. */
  onError?: (error: unknown) => void;
}

export interface AsyncSubscriptionHandle {
  /** Resolves once `subscribe` settles (either attaching, disposing immediately, or handling error). */
  ready: Promise<void>;
  /** Idempotently cancels callbacks and disposes the underlying listener immediately or on settlement. */
  dispose: () => void;
}

// Attaches an async subscription factory and exposes both its `ready` promise and idempotent `dispose`.
export function attachAsyncSubscriptionHandle(
  subscribe: (isActive: () => boolean) => Promise<() => void>,
  options?: AsyncSubscriptionOptions,
): AsyncSubscriptionHandle {
  let active = true;
  let disposed = false;
  let unlisten: (() => void) | null = null;
  const isActive = () => active;

  const ready = subscribe(isActive).then(
    (cleanup) => {
      if (active) {
        unlisten = cleanup;
      } else {
        cleanup();
      }
    },
    (error: unknown) => {
      if (!active) return;
      if (options?.onError) {
        options.onError(error);
      } else {
        console.warn("[pamu] failed to attach host subscription:", error);
      }
    },
  );

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    active = false;
    const cleanup = unlisten;
    unlisten = null;
    cleanup?.();
  };

  return { ready, dispose };
}

// Attaches an async subscription factory and returns its idempotent cleanup disposer.
export function attachAsyncSubscription(
  subscribe: (isActive: () => boolean) => Promise<() => void>,
  options?: AsyncSubscriptionOptions,
): () => void {
  return attachAsyncSubscriptionHandle(subscribe, options).dispose;
}
