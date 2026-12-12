/**
 * Serial preview-read queue that coalesces requests and releases queued work when tabs close.
 * In-flight transport responses are accepted only by the owning store's request token.
 */
import type { WorkspaceFilePreview } from "@pamu/contracts";

export interface PreviewReadTarget {
  workspaceId: string;
  worktreePath: string | null;
  relativePath: string;
}

/** Maximum number of queued preview reads retained before evicting the oldest pending entry. */
export const MAX_PENDING_READS = 64;

interface PreviewReadRequest extends PreviewReadTarget {
  rootKey: string;
  token: number;
}

interface PendingRead {
  request: PreviewReadRequest;
  promise: Promise<void>;
  resolve: () => void;
}

/**
 * Owns the preview store's serial transport reads and queued-request cancellation.
 */
export class PreviewReadQueue {
  private queued: PendingRead[] = [];
  private active: PendingRead | null = null;

  constructor(
    private readonly read: (
      target: PreviewReadTarget,
    ) => Promise<WorkspaceFilePreview>,
    private readonly accept: (
      request: PreviewReadRequest,
      result:
        | { kind: "ready"; preview: WorkspaceFilePreview }
        | { kind: "error"; error: unknown },
    ) => void,
  ) {}

  // Returns the existing request promise or queues one serial transport read.
  enqueue(request: PreviewReadRequest): Promise<void> {
    const existing = [this.active, ...this.queued].find(
      (item) => item?.request.token === request.token,
    );
    if (existing) return existing.promise;
    let resolve!: () => void;
    const promise = new Promise<void>((settle) => {
      resolve = settle;
    });
    while (this.queued.length >= MAX_PENDING_READS) {
      const evicted = this.queued.shift();
      evicted?.resolve();
    }
    this.queued.push({ request, promise, resolve });
    void this.pump();
    return promise;
  }

  // Cancels queued requests for closed or evicted tabs without interrupting another tab's read.
  cancel(rootKey: string, relativePath?: string): void {
    this.queued = this.queued.filter((item) => {
      const matches =
        item.request.rootKey === rootKey &&
        (relativePath === undefined ||
          item.request.relativePath === relativePath);
      if (matches) item.resolve();
      return !matches;
    });
  }

  // Delivers one read result and starts the next queued request after settlement.
  private async pump(): Promise<void> {
    if (this.active) return;
    const pending = this.queued.shift();
    if (!pending) return;
    this.active = pending;
    // Start transport calls after the store publishes its loading state.
    await Promise.resolve();
    let result: Parameters<PreviewReadQueue["accept"]>[1];
    try {
      result = { kind: "ready", preview: await this.read(pending.request) };
    } catch (error) {
      result = { kind: "error", error };
    }
    this.accept(pending.request, result);
    this.active = null;
    pending.resolve();
    void this.pump();
  }
}
