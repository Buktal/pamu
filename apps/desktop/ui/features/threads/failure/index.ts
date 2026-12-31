/**
 * Public facade for turn-level failure cards, detail inspection modal, and diagnostics helpers.
 */

export {
  TurnFailureCard,
  type TurnFailureRecoveryActions,
} from "./TurnFailureCard";
export {
  formatFailureDiagnosticsText,
  hasDistinctRawDetail,
  isLatestFailedTurn,
  resolveTurnFailure,
} from "./turnFailureModel";
