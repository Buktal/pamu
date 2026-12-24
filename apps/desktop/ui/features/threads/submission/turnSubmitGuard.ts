/**
 * Idempotent turn submission guard, bounded per-thread guard registry, and shared send dispatcher.
 * Prevents duplicate execution on rapid clicks/Enter and preserves the original turnId across Home-to-Thread retry handoffs.
 */
import { LRUCache } from "lru-cache";
import { extractErrorMessage } from "@/i18n";
import { MAX_CACHED_THREADS } from "@/lib/utils";

export interface PreparedSubmission {
  turnId: string;
  prompt: string;
}

/**
 * Coordinates in-flight submission locking and stable turnId assignment for one composer or thread.
 */
export class TurnSubmitGuard {
  private preparing = false;
  private inFlight = false;
  private pendingPrompt: string | null = null;
  private pendingTurnId: string | null = null;

  constructor(
    private readonly createTurnId: () => string = () => crypto.randomUUID(),
  ) {}

  // Acquires the pre-dispatch preparation lock (covering async reference validation and thread creation) against rapid double submits.
  tryEnterPreparation(): boolean {
    if (this.preparing || this.inFlight) return false;
    this.preparing = true;
    return true;
  }

  // Releases the pre-dispatch preparation lock without touching any active dispatch lock.
  leavePreparation(): void {
    this.preparing = false;
  }

  // Seeds an existing failed prompt and turnId so retrying in another view reuses the same idempotent turnId.
  seedPending(prompt: string, turnId: string): void {
    if (this.inFlight || this.preparing) return;
    this.pendingPrompt = prompt;
    this.pendingTurnId = turnId;
  }

  // Begins one submission, returning null when blank (unless attachments exist), already in flight, or locked in another preparation phase.
  begin(
    rawPrompt: string,
    allowEmptyPrompt = false,
    options?: { fromPreparation?: boolean },
  ): PreparedSubmission | null {
    if (this.inFlight) return null;
    if (this.preparing && !options?.fromPreparation) return null;
    if (!allowEmptyPrompt && rawPrompt.trim().length === 0) return null;

    if (this.pendingPrompt !== rawPrompt || this.pendingTurnId === null) {
      this.pendingPrompt = rawPrompt;
      this.pendingTurnId = this.createTurnId();
    }

    this.preparing = false;
    this.inFlight = true;
    return {
      turnId: this.pendingTurnId,
      prompt: rawPrompt,
    };
  }

  // Clears the in-flight lock and resets the pending turnId after a confirmed send.
  succeed(): void {
    this.inFlight = false;
    this.pendingPrompt = null;
    this.pendingTurnId = null;
  }

  // Releases the in-flight lock on failure while retaining pendingTurnId for idempotent retry of the same text.
  fail(): void {
    this.inFlight = false;
  }

  // Invalidates the cached pendingTurnId once the user edits the draft while idle.
  onDraftChanged(nextDraft: string): void {
    if (this.inFlight) return;
    if (nextDraft !== this.pendingPrompt) {
      this.pendingPrompt = null;
      this.pendingTurnId = null;
    }
  }
}

/**
 * Bounded LRU registry mapping thread IDs to TurnSubmitGuard instances so failed sends preserve turnId across view transitions.
 */
export class TurnSubmitRegistry {
  private readonly guards: LRUCache<string, TurnSubmitGuard>;

  constructor(
    maxEntries: number = MAX_CACHED_THREADS,
    private readonly createTurnId: () => string = () => crypto.randomUUID(),
  ) {
    this.guards = new LRUCache({ max: Math.max(1, maxEntries) });
  }

  // Returns the guard for threadId, creating and caching it within the LRU bound.
  get(threadId: string): TurnSubmitGuard {
    const existing = this.guards.get(threadId);
    if (existing) {
      return existing;
    }
    const created = new TurnSubmitGuard(this.createTurnId);
    this.guards.set(threadId, created);
    return created;
  }

  // Hands off a failed submission's prompt and turnId to a thread's guard so retrying preserves idempotency.
  seedPending(threadId: string, prompt: string, turnId: string): void {
    this.get(threadId).seedPending(prompt, turnId);
  }

  // Removes any cached submit guard when a thread is deleted.
  clear(threadId: string): void {
    this.guards.delete(threadId);
  }

  // Clears all cached submit guards across threads.
  clearAll(): void {
    this.guards.clear();
  }
}

/** Shared bounded per-thread submit guard registry for Home-to-Thread handoff and thread composers. */
export const threadSubmitRegistry = new TurnSubmitRegistry(MAX_CACHED_THREADS);

export interface DispatchIdempotentTurnOptions {
  guard: TurnSubmitGuard;
  threadId: string;
  readDraft: () => string;
  allowEmptyPrompt?: boolean;
  /** Set true when the caller already acquired `guard.tryEnterPreparation()` for this exact dispatch. */
  fromPreparation?: boolean;
  send: (params: {
    threadId: string;
    turnId: string;
    prompt: string;
  }) => Promise<void>;
  onSubmittingChange: (submitting: boolean) => void;
  onBeforeSend: () => void;
  onSuccess: () => void;
  onFailure: (message: string, submission: PreparedSubmission) => void;
  fallbackError: string;
}

// Executes one idempotent turn send, running onSuccess (such as draft clearing) before unlocking the guard.
export async function dispatchIdempotentTurn(
  options: DispatchIdempotentTurnOptions,
): Promise<boolean> {
  const submission = options.guard.begin(
    options.readDraft(),
    Boolean(options.allowEmptyPrompt),
    { fromPreparation: options.fromPreparation },
  );
  if (!submission) return false;

  options.onSubmittingChange(true);
  options.onBeforeSend();
  try {
    await options.send({
      threadId: options.threadId,
      turnId: submission.turnId,
      prompt: submission.prompt,
    });
    // Clear draft / update store state BEFORE releasing the guard lock to close rapid double-click races.
    options.onSuccess();
    options.guard.succeed();
    return true;
  } catch (error) {
    options.guard.fail();
    options.onFailure(
      extractErrorMessage(error) ?? options.fallbackError,
      submission,
    );
    return false;
  } finally {
    options.onSubmittingChange(false);
  }
}
