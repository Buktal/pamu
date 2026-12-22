/**
 * Public interface for the Thread projection module.
 * Exposes pure projection reducers, bounded LRU store, and React selectors while hiding
 * internal history-paging and frame-batching implementation details (`historyActions.ts`, `streamBatcher.ts`).
 */
export {
  appendHistoryPage,
  applyStreamMessage,
  getActiveCompactionTurn,
  getActiveStandardTurn,
  getActiveTurn,
  hasActiveCompaction,
  hasActiveTurn,
  isTurnStatusActive,
  MAX_CACHED_THREAD_PROJECTIONS,
  prependHistoryPage,
  providerNoticeKey,
  reconcileIncomingSnapshot,
  type ThreadProjection,
  type TurnItemDetailEntry,
  turnItemDetailKey,
} from "./reducer";
export {
  createThreadProjectionStore,
  type ThreadProjectionStoreState,
  type ThreadStreamTransport,
  threadProjectionStore,
  useThreadProjection,
  useTurnItemDetail,
} from "./store";
export {
  applyStreamDeltaBatch,
  MAX_PENDING_DELTA_BATCH_SIZE,
  type StreamFrameScheduler,
} from "./streamBatcher";
