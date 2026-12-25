/**
 * Shared bounded per-message block ordinal and assistant-UUID deduplicator for Claude Code streams.
 * Reused across top-level turns and nested subagents so empty streamed blocks and cumulative
 * multi-block assistant snapshots never desynchronize ordinals or emit duplicate content.
 */
import { LRUCache } from "lru-cache";
import { asRecord } from "@/util";

export type BlockDeduperKind = "text" | "thinking";

export type LazyStreamBlockRef = {
  kind: BlockDeduperKind;
  itemId: string | null;
};

export type StreamBlockEntryConstraint =
  LazyStreamBlockRef | { kind: "tool_use" };

// Allocates or increments a zero-based per-message ordinal in a bounded counter cache.
function nextOrdinal(
  counts: LRUCache<string, number>,
  messageId: string,
): number {
  const ordinal = counts.get(messageId) ?? 0;
  counts.set(messageId, ordinal + 1);
  return ordinal;
}

/**
 * Tracks bounded per-message text/thinking ordinals across streaming and snapshot frames,
 * plus seen `SDKAssistantMessage.uuid` values to suppress exact replays.
 */
export class ClaudeMessageBlockDeduper {
  readonly streamTextCounts: LRUCache<string, number>;
  readonly streamThinkingCounts: LRUCache<string, number>;
  readonly snapshotTextCounts: LRUCache<string, number>;
  readonly snapshotThinkingCounts: LRUCache<string, number>;
  readonly seenAssistantUuids: LRUCache<string, true>;

  constructor(maxEntries: number) {
    this.streamTextCounts = new LRUCache({ max: maxEntries });
    this.streamThinkingCounts = new LRUCache({ max: maxEntries });
    this.snapshotTextCounts = new LRUCache({ max: maxEntries });
    this.snapshotThinkingCounts = new LRUCache({ max: maxEntries });
    this.seenAssistantUuids = new LRUCache({ max: maxEntries });
  }

  // Returns true when `uuid` was already seen and records non-empty string UUIDs otherwise.
  isDuplicateAssistantUuid(uuid: unknown): boolean {
    if (typeof uuid !== "string" || uuid.length === 0) return false;
    if (this.seenAssistantUuids.has(uuid)) return true;
    this.seenAssistantUuids.set(uuid, true);
    return false;
  }

  // Allocates the next zero-based streamed block key for `messageId` and `kind`.
  allocateStreamKey(messageId: string, kind: BlockDeduperKind): string {
    const counts =
      kind === "text" ? this.streamTextCounts : this.streamThinkingCounts;
    return `${messageId}:${kind}:${nextOrdinal(counts, messageId)}`;
  }

  // Resolves a snapshot block key: multi-block frames address by local ordinal (handling cumulative replays),
  // while single-block frames advance sequentially across separate SDKAssistantMessage envelopes.
  resolveSnapshotKey(
    messageId: string,
    kind: BlockDeduperKind,
    localKindOrdinal: number,
    totalNonEmptyOfKindInFrame: number,
  ): string {
    const counts =
      kind === "text" ? this.snapshotTextCounts : this.snapshotThinkingCounts;
    if (totalNonEmptyOfKindInFrame > 1) {
      const prev = counts.get(messageId) ?? 0;
      if (localKindOrdinal + 1 > prev) {
        counts.set(messageId, localKindOrdinal + 1);
      }
      return `${messageId}:${kind}:${localKindOrdinal}`;
    }
    return `${messageId}:${kind}:${nextOrdinal(counts, messageId)}`;
  }
}

// Lazily allocates and stores a streamed block key only once non-empty text/thinking content arrives.
export function ensureNonEmptyStreamKey<
  T extends StreamBlockEntryConstraint,
>(params: {
  deduper: ClaudeMessageBlockDeduper;
  streamBlocks: LRUCache<number, T>;
  index: number;
  messageId: string;
  kind: BlockDeduperKind;
  createEntry: (itemId: string) => T;
}): string {
  const existing = params.streamBlocks.get(params.index);
  if (existing && existing.kind === params.kind && existing.itemId !== null) {
    return existing.itemId;
  }
  const itemId = params.deduper.allocateStreamKey(
    params.messageId,
    params.kind,
  );
  params.streamBlocks.set(params.index, params.createEntry(itemId));
  return itemId;
}

// Counts non-empty `text` and `thinking` blocks present in one assistant message content array.
export function countNonEmptySnapshotBlocks(content: readonly unknown[]): {
  textCount: number;
  thinkingCount: number;
} {
  let textCount = 0;
  let thinkingCount = 0;
  for (const rawBlock of content) {
    const block = asRecord(rawBlock);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string" && block.text) {
      textCount += 1;
    } else if (
      block.type === "thinking" &&
      typeof block.thinking === "string" &&
      block.thinking
    ) {
      thinkingCount += 1;
    }
  }
  return { textCount, thinkingCount };
}
