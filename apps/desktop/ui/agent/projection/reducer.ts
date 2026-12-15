/**
 * Pure thread projection reducer for live runtime snapshots and incremental events.
 * Enforces the read-only projection contract from docs/architecture/ui-layer.md:
 * snapshots replace wholesale, deltas apply only on strict seq continuity, and gaps never guess.
 */
import {
  AUTO_THREAD_TITLE_MAX_CHARS,
  MAX_CONNECTION_NOTICES,
  type ProviderNotice,
  type StreamMessage,
  type ThreadChange,
  type ThreadHistoryPage,
  type ThreadSnapshot,
  type Turn,
  type TurnItem,
  type TurnItemDetail,
  type TurnStatus,
} from "@pamu/contracts";
import { MAX_CACHED_THREADS } from "@/lib/utils";

/** Upper bound on cached thread projections kept in renderer memory across thread switches. */
export const MAX_CACHED_THREAD_PROJECTIONS = MAX_CACHED_THREADS;

/** Upper bound on on-demand full item details cached per thread in renderer memory; overflow evicts least-recently-used entries. */
export const MAX_CACHED_ITEM_DETAILS_PER_THREAD = 64;

export { AUTO_THREAD_TITLE_MAX_CHARS };

export type ThreadConnectionStatus =
  | "idle"
  | "connecting"
  | "live"
  | "recovering"
  | "error";

export interface TurnItemDetailEntry {
  status: "loading" | "loaded" | "error";
  detail: TurnItemDetail | null;
  error: string | null;
}

export interface ThreadProjection {
  threadId: string;
  snapshot: ThreadSnapshot | null;
  status: ThreadConnectionStatus;
  error: string | null;
  gapRecoveries: number;
  itemDetails: Record<string, TurnItemDetailEntry>;
  itemDetailOrder: string[];
  hasNewerHistory: boolean;
  newerCursor: string | null;
  loadingOlder: boolean;
  loadingNewer: boolean;
  historyError: string | null;
  anchoredTurnId: string | null;
  anchorNonce: number;
}

export interface ApplyStreamOptions {
  /** True when the UI is viewing an anchored older window detached from the live tail. */
  detachedTail?: boolean;
}

export type ApplyStreamResult =
  | { kind: "replaced"; snapshot: ThreadSnapshot }
  | { kind: "applied"; snapshot: ThreadSnapshot; change: ThreadChange }
  | { kind: "ignored-stale"; snapshot: ThreadSnapshot }
  | { kind: "gap-detected"; expectedSeq: number; receivedSeq: number };

// Builds the composite cache key for one on-demand turn item detail record.
export function turnItemDetailKey(turnId: string, itemId: string): string {
  return `${turnId}:${itemId}`;
}

// Retains only cached details belonging to terminal turns that still exist in the replacement snapshot.
export function pruneTurnItemDetailsForSnapshot(
  itemDetails: Record<string, TurnItemDetailEntry>,
  itemDetailOrder: string[],
  snapshot: ThreadSnapshot,
): {
  itemDetails: Record<string, TurnItemDetailEntry>;
  itemDetailOrder: string[];
} {
  if (itemDetailOrder.length === 0) {
    return { itemDetails, itemDetailOrder };
  }
  const terminalTurnIds = new Set<string>();
  for (const turn of snapshot.turns) {
    if (isTurnStatusTerminal(turn.status)) {
      terminalTurnIds.add(turn.id);
    }
  }
  const nextRecord: Record<string, TurnItemDetailEntry> = {};
  const nextOrder: string[] = [];
  for (const key of itemDetailOrder) {
    const separator = key.indexOf(":");
    const turnId = separator === -1 ? "" : key.slice(0, separator);
    const entry = itemDetails[key];
    if (entry && terminalTurnIds.has(turnId)) {
      nextRecord[key] = entry;
      nextOrder.push(key);
    }
  }
  return { itemDetails: nextRecord, itemDetailOrder: nextOrder };
}

// Checks whether a turn status is still in progress and has not reached a terminal state.
export function isTurnStatusActive(status: TurnStatus): boolean {
  return (
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "stopping"
  );
}

// Checks whether a turn status is terminal (completed, interrupted, or failed).
export function isTurnStatusTerminal(status: TurnStatus): boolean {
  return !isTurnStatusActive(status);
}

// Returns the currently active (non-terminal) turn in a snapshot, or null when idle.
export function getActiveTurn(snapshot: ThreadSnapshot | null): Turn | null {
  if (!snapshot) return null;
  for (let index = snapshot.turns.length - 1; index >= 0; index -= 1) {
    const turn = snapshot.turns[index];
    if (turn && isTurnStatusActive(turn.status)) {
      return turn;
    }
  }
  return null;
}

// Returns the currently active non-compaction turn (standard or imported), or null when idle.
export function getActiveStandardTurn(
  snapshot: ThreadSnapshot | null,
): Turn | null {
  if (!snapshot) return null;
  for (let index = snapshot.turns.length - 1; index >= 0; index -= 1) {
    const turn = snapshot.turns[index];
    if (turn && turn.kind !== "compaction" && isTurnStatusActive(turn.status)) {
      return turn;
    }
  }
  return null;
}

// Returns the currently active or queued dedicated compaction turn, or null when none is pending.
export function getActiveCompactionTurn(
  snapshot: ThreadSnapshot | null,
): Turn | null {
  if (!snapshot) return null;
  for (let index = snapshot.turns.length - 1; index >= 0; index -= 1) {
    const turn = snapshot.turns[index];
    if (turn && turn.kind === "compaction" && isTurnStatusActive(turn.status)) {
      return turn;
    }
  }
  return null;
}

// Returns whether the thread currently has a dedicated or inline auto-compaction running or queued.
export function hasActiveCompaction(snapshot: ThreadSnapshot | null): boolean {
  if (!snapshot) return false;
  if (getActiveCompactionTurn(snapshot) !== null) return true;
  const activeStandard = getActiveStandardTurn(snapshot);
  if (!activeStandard) return false;
  return activeStandard.items.some(
    (item) =>
      item.kind === "compaction" &&
      (item.status === "running" || item.status === "queued"),
  );
}

// Checks whether a snapshot currently has any non-terminal turn in progress.
export function hasActiveTurn(snapshot: ThreadSnapshot | null): boolean {
  return getActiveTurn(snapshot) !== null;
}

// Reconciles an incoming latest-page snapshot against already-loaded older pages without creating gaps or preserving stale data.
export function reconcileIncomingSnapshot(
  current: ThreadSnapshot | null,
  incoming: ThreadSnapshot,
  detachedTail = false,
): ThreadSnapshot {
  if (
    !current ||
    detachedTail ||
    current.thread.id !== incoming.thread.id ||
    !incoming.hasMoreHistory ||
    incoming.seq < current.seq ||
    incoming.turns.length === 0
  ) {
    return incoming;
  }

  const firstIncomingId = incoming.turns[0]?.id;
  if (!firstIncomingId) {
    return incoming;
  }
  const overlapIndex = current.turns.findIndex(
    (turn) => turn.id === firstIncomingId,
  );
  if (overlapIndex <= 0) {
    return incoming;
  }

  const preservedPrefix = current.turns.slice(0, overlapIndex);
  const mergedTurns = [...preservedPrefix, ...incoming.turns];
  return {
    ...incoming,
    turns: mergedTurns,
    olderCursor: current.olderCursor,
    hasMoreHistory: current.hasMoreHistory,
    totalTurnCount: Math.max(incoming.totalTurnCount, mergedTurns.length),
  };
}

// Prepends an older history page ahead of currently loaded turns without duplicates, out-of-order entries, or seq mutation.
export function prependHistoryPage(
  current: ThreadSnapshot,
  page: ThreadHistoryPage,
): ThreadSnapshot {
  const existingIds = new Set(current.turns.map((turn) => turn.id));
  const uniqueOlder = page.turns.filter((turn) => !existingIds.has(turn.id));
  const mergedTurns =
    uniqueOlder.length > 0 ? [...uniqueOlder, ...current.turns] : current.turns;
  return {
    ...current,
    turns: mergedTurns,
    olderCursor: page.olderCursor,
    hasMoreHistory: page.hasMoreHistory,
    totalTurnCount: Math.max(
      current.totalTurnCount,
      page.totalTurnCount,
      mergedTurns.length,
    ),
  };
}

// Appends a newer history page after an anchored window without duplicates or seq mutation.
export function appendHistoryPage(
  current: ThreadSnapshot,
  page: ThreadHistoryPage,
): {
  snapshot: ThreadSnapshot;
  hasNewerHistory: boolean;
  newerCursor: string | null;
} {
  const merged = current.turns.slice();
  const indexById = new Map<string, number>();
  for (let index = 0; index < merged.length; index += 1) {
    const turn = merged[index];
    if (turn) indexById.set(turn.id, index);
  }
  for (const incoming of page.turns) {
    const existingIndex = indexById.get(incoming.id);
    if (existingIndex !== undefined) {
      merged[existingIndex] = incoming;
    } else {
      indexById.set(incoming.id, merged.length);
      merged.push(incoming);
    }
  }
  return {
    snapshot: {
      ...current,
      turns: merged,
      totalTurnCount: Math.max(
        current.totalTurnCount,
        page.totalTurnCount,
        merged.length,
      ),
    },
    hasNewerHistory: page.hasNewerHistory,
    newerCursor: page.newerCursor,
  };
}

// Replaces the visible turn window with an anchor-loaded page while preserving thread metadata and stream seq continuity.
export function applyAnchoredHistoryPage(
  current: ThreadSnapshot,
  page: ThreadHistoryPage,
): {
  snapshot: ThreadSnapshot;
  hasNewerHistory: boolean;
  newerCursor: string | null;
  anchoredTurnId: string | null;
} {
  return {
    snapshot: {
      ...current,
      turns: page.turns,
      olderCursor: page.olderCursor,
      hasMoreHistory: page.hasMoreHistory,
      totalTurnCount: Math.max(
        current.totalTurnCount,
        page.totalTurnCount,
        page.turns.length,
      ),
    },
    hasNewerHistory: page.hasNewerHistory,
    newerCursor: page.newerCursor,
    anchoredTurnId: page.anchorTurnId,
  };
}

// Applies a single stream message against the current snapshot without mutating inputs or calling side-effectful globals.
export function applyStreamMessage(
  current: ThreadSnapshot | null,
  message: StreamMessage,
  nowMs?: number,
  options?: ApplyStreamOptions,
): ApplyStreamResult {
  // Snapshots replace stale state, preserving already-loaded older prefix only on contiguous overlap.
  if (message.type === "snapshot") {
    return {
      kind: "replaced",
      snapshot: reconcileIncomingSnapshot(
        current,
        message.snapshot,
        Boolean(options?.detachedTail),
      ),
    };
  }

  if (current === null) {
    return {
      kind: "gap-detected",
      expectedSeq: 1,
      receivedSeq: message.seq,
    };
  }

  if (message.seq <= current.seq) {
    return { kind: "ignored-stale", snapshot: current };
  }

  if (message.seq !== current.seq + 1) {
    return {
      kind: "gap-detected",
      expectedSeq: current.seq + 1,
      receivedSeq: message.seq,
    };
  }

  const next = applyThreadChangeAtSeq(
    current,
    message.seq,
    message.change,
    nowMs,
    Boolean(options?.detachedTail),
  );
  if (!next) {
    return {
      kind: "gap-detected",
      expectedSeq: current.seq + 1,
      receivedSeq: message.seq,
    };
  }

  return { kind: "applied", snapshot: next, change: message.change };
}

// Upserts one TurnItem inside a turn's ordered item array without mutating the input array.
function upsertTurnItem(items: TurnItem[], nextItem: TurnItem): TurnItem[] {
  const existingIndex = items.findIndex((item) => item.id === nextItem.id);
  if (existingIndex === -1) {
    return [...items, nextItem];
  }
  const copy = items.slice();
  copy[existingIndex] = nextItem;
  return copy;
}

// Updates one turn inside a snapshot by ID without mutating inputs, returning null when the turn is missing (or advancing seq when detached).
function updateTurnById(
  current: ThreadSnapshot,
  nextSeq: number,
  turnId: string,
  updater: (target: Turn) => Turn | null,
  bumpUpdatedAt?: number,
  detachedTail = false,
): ThreadSnapshot | null {
  const index = current.turns.findIndex((turn) => turn.id === turnId);
  if (index === -1) {
    if (!detachedTail) return null;
    return {
      ...current,
      seq: nextSeq,
      thread:
        bumpUpdatedAt !== undefined
          ? { ...current.thread, updatedAt: bumpUpdatedAt }
          : current.thread,
    };
  }
  const target = current.turns[index];
  if (!target) return null;
  const updated = updater(target);
  if (!updated) return null;
  const turns = current.turns.slice();
  turns[index] = updated;
  return {
    ...current,
    seq: nextSeq,
    thread:
      bumpUpdatedAt !== undefined
        ? { ...current.thread, updatedAt: bumpUpdatedAt }
        : current.thread,
    turns,
  };
}

// Appends a streaming text delta to an assistant_text item or creates a new item if absent.
function applyTextDeltaToTurn(
  target: Turn,
  itemId: string,
  text: string,
  nowMs?: number,
): Turn | null {
  const existingItemIndex = target.items.findIndex(
    (item) => item.id === itemId && item.kind === "assistant_text",
  );
  let nextItems: TurnItem[];
  if (existingItemIndex === -1) {
    nextItems = [
      ...target.items,
      {
        kind: "assistant_text",
        id: itemId,
        text,
        createdAt: nowMs ?? target.startedAt,
      },
    ];
  } else {
    const existingItem = target.items[existingItemIndex];
    if (existingItem?.kind !== "assistant_text") return null;
    nextItems = target.items.slice();
    nextItems[existingItemIndex] = {
      ...existingItem,
      text: existingItem.text + text,
    };
  }
  return {
    ...target,
    response: target.response + text,
    items: nextItems,
  };
}

// Applies a reasoning_text or tool_output delta onto an existing turn item, returning null if missing or mismatched.
function applyTurnItemDeltaToTurn(
  target: Turn,
  change: Extract<ThreadChange, { type: "turnItemDelta" }>,
): Turn | null {
  const itemIndex = target.items.findIndex((item) => item.id === change.itemId);
  if (itemIndex === -1) return null;
  const existingItem = target.items[itemIndex];
  if (!existingItem) return null;

  let updatedItem: TurnItem | null = null;
  if (change.field === "reasoning_text" && existingItem.kind === "reasoning") {
    updatedItem = {
      ...existingItem,
      text: change.replace ? change.text : existingItem.text + change.text,
      truncated: change.truncated,
    };
  } else if (
    change.field === "tool_output" &&
    existingItem.kind === "tool_call"
  ) {
    const incomingSpans = change.spans;
    const nextSpans = change.replace
      ? (incomingSpans ?? [])
      : incomingSpans && incomingSpans.length > 0
        ? [...existingItem.outputSpans, ...incomingSpans]
        : existingItem.outputSpans;
    updatedItem = {
      ...existingItem,
      output: change.replace
        ? change.text
        : (existingItem.output ?? "") + change.text,
      outputSpans: nextSpans,
      outputTruncated: change.truncated,
    };
  }
  if (!updatedItem) return null;

  const nextItems = target.items.slice();
  nextItems[itemIndex] = updatedItem;
  return { ...target, items: nextItems };
}

// Applies a turnAdded change onto the current thread snapshot, respecting locked titles and detached tails.
function applyTurnAddedChange(
  current: ThreadSnapshot,
  nextSeq: number,
  change: Extract<ThreadChange, { type: "turnAdded" }>,
  nowMs?: number,
  detachedTail = false,
): ThreadSnapshot {
  const exists = current.turns.some((turn) => turn.id === change.turn.id);
  const turns =
    exists || detachedTail ? current.turns : [...current.turns, change.turn];
  // Mirror core/src/store_threads.rs: locked titles never get overwritten by the first prompt.
  const derivedTitle = current.thread.titleLocked
    ? current.thread.title
    : (current.thread.title ??
      change.turn.prompt.slice(0, AUTO_THREAD_TITLE_MAX_CHARS));
  return {
    ...current,
    seq: nextSeq,
    thread: {
      ...current.thread,
      title: derivedTitle,
      updatedAt: nowMs ?? current.thread.updatedAt,
    },
    turns,
    totalTurnCount: exists
      ? current.totalTurnCount
      : Math.max(current.totalTurnCount + 1, turns.length),
  };
}

// Merges a threadMetadataUpdated change payload onto the existing thread metadata record.
function applyThreadMetadataPatch(
  thread: ThreadSnapshot["thread"],
  change: Extract<ThreadChange, { type: "threadMetadataUpdated" }>,
): ThreadSnapshot["thread"] {
  return {
    ...thread,
    title: change.title,
    titleLocked: change.titleLocked,
    pinnedAt: change.pinnedAt,
    archivedAt: change.archivedAt,
    permissionMode: change.permissionMode,
    modelId: change.modelId,
    reasoningEffort: change.reasoningEffort,
  };
}

// Computes a stable identity key for deduplicating runtime provider notices.
export function providerNoticeKey(notice: ProviderNotice): string {
  switch (notice.kind) {
    case "permission_downgraded":
      return `permission_downgraded:${notice.requestedMode}:${notice.effectiveMode}`;
    case "external_mcp_env_collision":
      return `external_mcp_env_collision:${notice.serverName}:${notice.envName}:${notice.protectedVar}`;
    case "model_catalog_refresh_failed":
      return `model_catalog_refresh_failed:${notice.detail}`;
    case "external_mcp_registration_failed":
      return `external_mcp_registration_failed:${notice.serverName}:${notice.detail}`;
    case "external_mcp_transport_unsupported":
      return `external_mcp_transport_unsupported:${notice.serverName}:${notice.transport}`;
    case "remote_mcp_isolation_notice":
      return `remote_mcp_isolation_notice:${notice.serverUrl}:${notice.unsyncedServers.join(",")}`;
  }
}

// Appends a unique runtime provider notice onto the snapshot while keeping the queue bounded.
function applyProviderNotice(
  current: ThreadSnapshot,
  nextSeq: number,
  notice: ProviderNotice,
): ThreadSnapshot {
  const key = providerNoticeKey(notice);
  if (current.notices.some((existing) => providerNoticeKey(existing) === key)) {
    return { ...current, seq: nextSeq };
  }
  const nextNotices = [...current.notices, notice];
  const boundedNotices =
    nextNotices.length > MAX_CONNECTION_NOTICES
      ? nextNotices.slice(nextNotices.length - MAX_CONNECTION_NOTICES)
      : nextNotices;
  return { ...current, seq: nextSeq, notices: boundedNotices };
}

// Appends an interactionOpened request onto the snapshot when its ID is not already present.
function applyInteractionOpened(
  current: ThreadSnapshot,
  nextSeq: number,
  request: Extract<ThreadChange, { type: "interactionOpened" }>["request"],
): ThreadSnapshot {
  const exists = current.requests.some((req) => req.id === request.id);
  return {
    ...current,
    seq: nextSeq,
    requests: exists ? current.requests : [...current.requests, request],
  };
}

// Applies a turnState transition onto a single turn record.
function applyTurnStateToTurn(
  target: Turn,
  change: Extract<ThreadChange, { type: "turnState" }>,
): Turn {
  return {
    ...target,
    status: change.status,
    error: change.error,
    failure: change.failure ?? target.failure,
    completedAt: change.completedAt ?? target.completedAt,
    queue: change.queue,
  };
}

// Updates the thread's active provider instance binding snapshot.
function applyProviderBindingUpdated(
  current: ThreadSnapshot,
  nextSeq: number,
  change: Extract<ThreadChange, { type: "providerBindingUpdated" }>,
): ThreadSnapshot {
  return {
    ...current,
    seq: nextSeq,
    thread: {
      ...current.thread,
      provider: change.provider,
      instanceId: change.instanceId,
      instanceDisplayName: change.instanceDisplayName,
      instanceAccentColor: change.instanceAccentColor,
      instanceDeleted: change.instanceDeleted,
      nativeSession: change.nativeSession,
    },
  };
}

// Applies turn-targeted changes via updateTurnById while preserving detached-tail seq advancement.
function applyTurnScopedChange(
  current: ThreadSnapshot,
  nextSeq: number,
  change: Extract<
    ThreadChange,
    {
      type:
        | "textDelta"
        | "turnItemUpserted"
        | "turnItemDelta"
        | "turnState"
        | "turnCheckpointUpdated";
    }
  >,
  nowMs?: number,
  detachedTail = false,
): ThreadSnapshot | null {
  switch (change.type) {
    case "textDelta":
      return updateTurnById(
        current,
        nextSeq,
        change.turnId,
        (target) =>
          applyTextDeltaToTurn(target, change.itemId, change.text, nowMs),
        undefined,
        detachedTail,
      );
    case "turnItemUpserted":
      return updateTurnById(
        current,
        nextSeq,
        change.turnId,
        (target) => ({
          ...target,
          items: upsertTurnItem(target.items, change.item),
        }),
        undefined,
        detachedTail,
      );
    case "turnItemDelta":
      return updateTurnById(
        current,
        nextSeq,
        change.turnId,
        (target) => applyTurnItemDeltaToTurn(target, change),
        undefined,
        detachedTail,
      );
    case "turnState":
      return updateTurnById(
        current,
        nextSeq,
        change.turnId,
        (target) => applyTurnStateToTurn(target, change),
        nowMs ?? current.thread.updatedAt,
        detachedTail,
      );
    case "turnCheckpointUpdated":
      return updateTurnById(
        current,
        nextSeq,
        change.turnId,
        (target) => ({ ...target, checkpoint: change.checkpoint }),
        undefined,
        detachedTail,
      );
  }
}

// Applies one contiguous ThreadChange onto an existing snapshot, returning null if a target turn or item is missing.
export function applyThreadChangeAtSeq(
  current: ThreadSnapshot,
  nextSeq: number,
  change: ThreadChange,
  nowMs?: number,
  detachedTail = false,
): ThreadSnapshot | null {
  switch (change.type) {
    case "turnAdded":
      return applyTurnAddedChange(
        current,
        nextSeq,
        change,
        nowMs,
        detachedTail,
      );
    case "textDelta":
    case "turnItemUpserted":
    case "turnItemDelta":
    case "turnState":
    case "turnCheckpointUpdated":
      return applyTurnScopedChange(
        current,
        nextSeq,
        change,
        nowMs,
        detachedTail,
      );
    case "planUpdated":
      return { ...current, seq: nextSeq, plan: change.plan };
    case "interactionOpened":
      return applyInteractionOpened(current, nextSeq, change.request);
    case "interactionClosed":
      return {
        ...current,
        seq: nextSeq,
        requests: current.requests.filter((req) => req.id !== change.requestId),
      };
    case "threadMetadataUpdated":
      return {
        ...current,
        seq: nextSeq,
        thread: applyThreadMetadataPatch(current.thread, change),
      };
    case "capabilitiesUpdated":
      return { ...current, seq: nextSeq, capabilities: change.capabilities };
    case "providerNotice":
      return applyProviderNotice(current, nextSeq, change.notice);
    case "contextUsageUpdated":
      return {
        ...current,
        seq: nextSeq,
        thread: {
          ...current.thread,
          contextUsage: change.usage,
          contextUsagePending: change.pending,
        },
      };
    case "providerBindingUpdated":
      return applyProviderBindingUpdated(current, nextSeq, change);
  }
}

// Checks whether a thread change affects sidebar metadata (title, pin/archive flags, recency, provider binding, or terminal state).
export function changeAffectsThreadMetadata(change: ThreadChange): boolean {
  if (
    change.type === "turnAdded" ||
    change.type === "threadMetadataUpdated" ||
    change.type === "providerBindingUpdated"
  ) {
    return true;
  }
  if (change.type === "turnState" && isTurnStatusTerminal(change.status)) {
    return true;
  }
  return false;
}
