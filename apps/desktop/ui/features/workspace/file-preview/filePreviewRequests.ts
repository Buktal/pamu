/**
 * Serial preview-read queue that coalesces requests and releases queued work when tabs close.
 * In-flight transport responses are accepted only by the owning store's request token.
 */
import type { WorkspaceFilePreview } from "@pamu/contracts";
import { Semaphore } from "es-toolkit";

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
  started: boolean;
  cancelled: boolean;
}

/**
 * Owns the preview store's serial transport reads via `es-toolkit` `Semaphore(1)` and queued-request cancellation.
 */
export class PreviewReadQueue {
  private readonly semaphore = new Semaphore(1);
  private readonly pendingByToken = new Map<number, PendingRead>();
  private active: PendingRead | null = null;
  private queued: PendingRead[] = [];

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

  // Returns the existing request promise or queues one serial transport read guarded by `Semaphore(1)`.
  enqueue(request: PreviewReadRequest): Promise<void> {
    const existing = this.pendingByToken.get(request.token);
    if (existing) return existing.promise;

    let resolve!: () => void;
    const promise = new Promise<void>((settle) => {
      resolve = settle;
    });
    const entry: PendingRead = {
      request,
      promise,
      resolve,
      started: false,
      cancelled: false,
    };

    if (this.active === null) {
      this.active = entry;
    } else {
      while (this.queued.length >= MAX_PENDING_READS) {
        const evicted = this.queued.shift();
        if (evicted) {
          evicted.cancelled = true;
          this.pendingByToken.delete(evicted.request.token);
          evicted.resolve();
        }
      }
      this.queued.push(entry);
    }

    this.pendingByToken.set(request.token, entry);
    void this.runEntry(entry);
    return promise;
  }

  // Cancels queued requests for closed or evicted tabs without interrupting an active read.
  cancel(rootKey: string, relativePath?: string): void {
    this.queued = this.queued.filter((item) => {
      const matches =
        !item.started &&
        item.request.rootKey === rootKey &&
        (relativePath === undefined ||
          item.request.relativePath === relativePath);
      if (matches) {
        item.cancelled = true;
        this.pendingByToken.delete(item.request.token);
        item.resolve();
      }
      return !matches;
    });
  }

  // Acquires the single transport permit, delivers the read result, and releases cleanly.
  private async runEntry(entry: PendingRead): Promise<void> {
    await this.semaphore.acquire();
    try {
      if (entry.cancelled) return;
      entry.started = true;
      this.active = entry;
      this.queued = this.queued.filter((item) => item !== entry);
      let result: Parameters<PreviewReadQueue["accept"]>[1];
      try {
        result = { kind: "ready", preview: await this.read(entry.request) };
      } catch (error) {
        result = { kind: "error", error };
      }
      this.accept(entry.request, result);
    } finally {
      if (this.active === entry) {
        this.active = null;
      }
      this.pendingByToken.delete(entry.request.token);
      entry.resolve();
      this.semaphore.release();
    }
  }
}
