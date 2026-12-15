/**
 * Public interface for the Thread projection module.
 * Exposes pure projection reducers, bounded LRU store, and React selectors while hiding
 * internal history-paging and frame-batching implementation details (`historyActions.ts`, `streamBatcher.ts`).
 */
export {
  type ApplyStreamOptions,
  type ApplyStreamResult,
  AUTO_THREAD_TITLE_MAX_CHARS,
  appendHistoryPage,
  applyAnchoredHistoryPage,
  applyStreamMessage,
  changeAffectsThreadMetadata,
  getActiveCompactionTurn,
  getActiveStandardTurn,
  getActiveTurn,
  hasActiveCompaction,
  hasActiveTurn,
  isTurnStatusActive,
  isTurnStatusTerminal,
  MAX_CACHED_ITEM_DETAILS_PER_THREAD,
  MAX_CACHED_THREAD_PROJECTIONS,
  prependHistoryPage,
  providerNoticeKey,
  pruneTurnItemDetailsForSnapshot,
  reconcileIncomingSnapshot,
  type ThreadConnectionStatus,
  type ThreadProjection,
  type TurnItemDetailEntry,
  turnItemDetailKey,
} from "./reducer";
export {
  type ActivateThreadOptions,
  type CreateThreadProjectionStoreOptions,
  createThreadProjectionStore,
  type ThreadProjectionStoreState,
  type ThreadStreamTransport,
  threadProjectionStore,
  useThreadProjection,
  useTurnItemDetail,
} from "./store";
export {
  type ApplyStreamBatchResult,
  applyStreamDeltaBatch,
  MAX_PENDING_DELTA_BATCH_SIZE,
  type StreamFrameScheduler,
} from "./streamBatcher";
