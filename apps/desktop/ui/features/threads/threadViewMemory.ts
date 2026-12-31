/**
 * Bounded per-thread LRU view memory preserving both scroll reading anchors and expanded disclosure keys
 * (completed-turn work folds, consecutive activity groups, tool call panels, and reasoning rows) across thread switches.
 */
import { LRUCache } from "lru-cache";
import { useCallback, useSyncExternalStore } from "react";
import { MAX_CACHED_THREADS } from "@/lib/utils";
import { useQuestionDraftStore } from "./interactions/questionDraftStore";
import { threadSubmitRegistry } from "./submission";
import { clearThreadEditAndResendState } from "./submission/editAndResend";
import { clearThreadCompactionLatch } from "./submission/useThreadSubmissionHandlers";
import type { ScrollAnchorState } from "./timeline/scrollAnchor";

/** Maximum expanded disclosure keys retained per thread so long histories cannot grow renderer memory unboundedly. */
export const MAX_DISCLOSURE_KEYS_PER_THREAD = 512;

interface ThreadViewEntry {
  scroll: ScrollAnchorState | undefined;
  disclosures: LRUCache<string, true>;
}

/**
 * Bounded per-thread LRU store pairing scroll offsets with disclosure expansion states so thread switches
 * restore both reading position and expanded work/tool panels atomically under a shared eviction cap.
 */
export class ThreadViewMemory {
  private readonly entries: LRUCache<string, ThreadViewEntry>;
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(
    maxEntries: number = MAX_CACHED_THREADS,
    private readonly maxDisclosuresPerThread: number = MAX_DISCLOSURE_KEYS_PER_THREAD,
  ) {
    this.entries = new LRUCache({ max: Math.max(1, maxEntries) });
  }

  // Retrieves or initializes one thread's view entry while refreshing its LRU recency.
  private ensureEntry(threadId: string): ThreadViewEntry {
    const existing = this.entries.get(threadId);
    if (existing) {
      return existing;
    }
    const created: ThreadViewEntry = {
      scroll: undefined,
      disclosures: new LRUCache({
        max: Math.max(1, this.maxDisclosuresPerThread),
      }),
    };
    this.entries.set(threadId, created);
    return created;
  }

  // Notifies disclosure subscribers for one thread after an expansion change.
  private notify(threadId: string): void {
    const threadListeners = this.listeners.get(threadId);
    if (!threadListeners) return;
    for (const listener of threadListeners) {
      listener();
    }
  }

  // Persists a thread's scroll anchor state while preserving its remembered disclosures and LRU cap.
  saveScroll(threadId: string, state: ScrollAnchorState): void {
    const entry = this.ensureEntry(threadId);
    entry.scroll = state;
  }

  // Retrieves the last saved scroll anchor state for a thread if still cached.
  getScroll(threadId: string): ScrollAnchorState | undefined {
    return this.entries.peek(threadId)?.scroll;
  }

  // Checks whether a specific disclosure key (work fold, activity group, tool, or reasoning) is expanded.
  isDisclosureExpanded(threadId: string, disclosureKey: string): boolean {
    return this.entries.peek(threadId)?.disclosures.has(disclosureKey) ?? false;
  }

  // Sets one disclosure key's expanded state inside the bounded per-thread LRU cache and notifies subscribers.
  setDisclosureExpanded(
    threadId: string,
    disclosureKey: string,
    expanded: boolean,
  ): void {
    const entry = this.ensureEntry(threadId);
    const currentlyExpanded = entry.disclosures.has(disclosureKey);
    if (currentlyExpanded === expanded) return;
    if (expanded) {
      entry.disclosures.set(disclosureKey, true);
    } else {
      entry.disclosures.delete(disclosureKey);
    }
    this.notify(threadId);
  }

  // Toggles one disclosure key's expanded state and returns the new boolean value.
  toggleDisclosure(threadId: string, disclosureKey: string): boolean {
    const next = !this.isDisclosureExpanded(threadId, disclosureKey);
    this.setDisclosureExpanded(threadId, disclosureKey, next);
    return next;
  }

  // Atomically expands multiple disclosure keys (e.g. work fold + activity group on Mod+F jump) with one notification.
  expandDisclosures(
    threadId: string,
    disclosureKeys: readonly string[],
  ): boolean {
    if (disclosureKeys.length === 0) return false;
    const entry = this.ensureEntry(threadId);
    let changed = false;
    for (const key of disclosureKeys) {
      if (!entry.disclosures.has(key)) {
        changed = true;
      }
      entry.disclosures.set(key, true);
    }
    if (changed) {
      this.notify(threadId);
    }
    return changed;
  }

  // Removes remembered scroll position and disclosure keys for a deleted thread.
  clearThread(threadId: string): void {
    if (!this.entries.delete(threadId)) return;
    this.notify(threadId);
  }

  // Clears all cached scroll positions, disclosure keys, and active listeners across threads.
  clear(): void {
    this.entries.clear();
    this.listeners.clear();
  }

  // Subscribes to disclosure state changes for a single thread and returns an unsubscribe cleanup function.
  subscribe(threadId: string, listener: () => void): () => void {
    let threadListeners = this.listeners.get(threadId);
    if (!threadListeners) {
      threadListeners = new Set();
      this.listeners.set(threadId, threadListeners);
    }
    threadListeners.add(listener);
    return () => {
      const current = this.listeners.get(threadId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(threadId);
      }
    };
  }
}

/** Shared bounded scroll and disclosure memory across thread switches within the desktop renderer session. */
export const threadViewMemory = new ThreadViewMemory(
  MAX_CACHED_THREADS,
  MAX_DISCLOSURE_KEYS_PER_THREAD,
);

// React hook subscribing one disclosure row (work fold, activity group, tool, or reasoning) to threadViewMemory.
export function useThreadDisclosure(
  threadId: string,
  disclosureKey: string,
): readonly [boolean, () => void] {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      threadViewMemory.subscribe(threadId, onStoreChange),
    [threadId],
  );
  const getSnapshot = useCallback(
    () => threadViewMemory.isDisclosureExpanded(threadId, disclosureKey),
    [disclosureKey, threadId],
  );
  const expanded = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const toggle = useCallback(() => {
    threadViewMemory.toggleDisclosure(threadId, disclosureKey);
  }, [disclosureKey, threadId]);
  return [expanded, toggle] as const;
}

// Purges all renderer-local UI state owned by features/threads (scroll/disclosure memory, question drafts, submit guard).
export function clearThreadUiState(threadId: string): void {
  threadViewMemory.clearThread(threadId);
  useQuestionDraftStore.getState().clearThreadDrafts(threadId);
  threadSubmitRegistry.clear(threadId);
  clearThreadCompactionLatch(threadId);
  clearThreadEditAndResendState(threadId);
}
