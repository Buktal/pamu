/**
 * Per-file serialized save queue guaranteeing that explicit saves for the same workspace file
 * never execute concurrently or commit out of order. Coalesces rapid follow-up save requests into
 * a single trailing write using the newest confirmed revision, and halts queued writes on conflict or error.
 */

export interface SaveQueueOptions {
  force?: boolean;
  allowCreateIfMissing?: boolean;
}

interface PendingFollowUp<TResult> {
  options: SaveQueueOptions;
  resolvers: Array<(result: TResult) => void>;
}

interface ActiveSaveSlot<TResult> {
  pending: PendingFollowUp<TResult> | null;
}

/**
 * Coordinates strictly sequential asynchronous save executions keyed by workspace file identity.
 */
export class WorkspaceFileSaveQueue<TResult extends { kind: string }> {
  private readonly slots = new Map<string, ActiveSaveSlot<TResult>>();

  // Enqueues one save pass for `key`, resolving each caller as soon as its own pass settles.
  enqueue(
    key: string,
    options: SaveQueueOptions,
    execute: (options: SaveQueueOptions) => Promise<TResult>,
  ): Promise<TResult> {
    const existing = this.slots.get(key);
    if (existing) {
      return new Promise<TResult>((resolve) => {
        if (existing.pending) {
          existing.pending.options = {
            force: Boolean(existing.pending.options.force || options.force),
            allowCreateIfMissing: Boolean(
              existing.pending.options.allowCreateIfMissing ||
                options.allowCreateIfMissing,
            ),
          };
          existing.pending.resolvers.push(resolve);
        } else {
          existing.pending = {
            options: { ...options },
            resolvers: [resolve],
          };
        }
      });
    }

    const slot: ActiveSaveSlot<TResult> = { pending: null };
    this.slots.set(key, slot);

    return new Promise<TResult>((initialResolve) => {
      void (async () => {
        let currentOptions = options;
        let currentResolvers: Array<(result: TResult) => void> = [
          initialResolve,
        ];

        try {
          while (true) {
            const result = await execute(currentOptions);
            for (const resolve of currentResolvers) {
              resolve(result);
            }

            const nextPending = slot.pending;
            if (!nextPending) {
              return;
            }
            slot.pending = null;

            // Stop queued writes immediately if the previous pass hit a conflict, path change, or error.
            if (result.kind !== "saved" && result.kind !== "noop") {
              for (const resolve of nextPending.resolvers) {
                resolve(result);
              }
              return;
            }

            currentOptions = nextPending.options;
            currentResolvers = nextPending.resolvers;
          }
        } finally {
          if (this.slots.get(key) === slot) {
            this.slots.delete(key);
          }
        }
      })();
    });
  }

  // Drops all tracked queue slots (intended for unit test teardown).
  reset(): void {
    this.slots.clear();
  }
}
