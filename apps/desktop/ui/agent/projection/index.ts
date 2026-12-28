/**
 * Public interface for the Thread projection module.
 * Exposes pure projection reducers, bounded LRU store, and React selectors while hiding
 * internal history-paging and frame-batching implementation details (`historyActions.ts`, `streamBatcher.ts`).
 */

export {
  appendHistoryPage,
  isTurnStatusActive,
  MAX_CACHED_THREAD_PROJECTIONS,
  prependHistoryPage,
  reconcileIncomingSnapshot,
  type ThreadProjection,
  type TurnItemDetailEntry,
  turnItemDetailKey,
} from "./historyMerge";
export {
  type ActiveMutatingExecutionRoot,
  deriveAllActiveMutatingExecutionRoots,
  matchesActiveMutatingExecutionRoot,
} from "./mutatingRoots";
export {
  applyStreamMessage,
  getActiveCompactionTurn,
  getActiveStandardTurn,
  getActiveTurn,
  hasActiveCompaction,
  providerNoticeKey,
} from "./reducer";
export {
  createThreadProjectionStore,
  MAX_CONCURRENT_PROJECTION_STREAMS,
  type ThreadProjectionStoreState,
  threadProjectionStore,
  useThreadProjection,
  useTurnItemDetail,
} from "./store";
export {
  applyStreamDeltaBatch,
  MAX_PENDING_DELTA_BATCH_SIZE,
  type StreamFrameScheduler,
} from "./streamBatcher";
