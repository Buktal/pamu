/**
 * Public interface for the Thread projection module.
 * Exposes pure projection reducers, bounded LRU store, and React selectors while hiding
 * internal history-paging action wiring (`historyActions.ts`).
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
  getInterruptedRestore,
  hasActiveCompaction,
  hasActiveTurn,
  isTurnStatusActive,
  isTurnStatusTerminal,
  MAX_CACHED_ITEM_DETAILS_PER_THREAD,
  MAX_CACHED_THREAD_PROJECTIONS,
  prependHistoryPage,
  pruneTurnItemDetailsForSnapshot,
  reconcileIncomingSnapshot,
  type ThreadConnectionStatus,
  type ThreadProjection,
  type TurnItemDetailEntry,
  turnItemDetailKey,
} from "./reducer";
export {
  type ActivateThreadOptions,
  createThreadProjectionStore,
  type ThreadProjectionStoreState,
  type ThreadStreamTransport,
  threadProjectionStore,
  useThreadInterruptedRestore,
  useThreadProjection,
  useTurnItemDetail,
} from "./store";
