/**
 * Public entry point for pure inline diff comment models, anchor catalog extraction,
 * refresh reconciliation, and `pamu-quote` serialization helpers.
 */
export {
  buildCheckpointDiffCommentScopeKey,
  buildDiffReviewSubmissionPayload,
  createDiffCommentId,
  type DiffCommentSide,
  type DiffLineCatalog,
  type DiffLineComment,
  type DiffLineCommentDraftInput,
  type DiffLineRange,
  diffCommentToSelectionQuote,
  extractDiffCodeExcerpt,
  extractDiffLineCatalog,
  formatDiffLineRangeLabel,
  MAX_DIFF_COMMENT_BODY_CHARS,
  MAX_DIFF_COMMENT_EXCERPT_CHARS,
  MAX_DIFF_COMMENT_ROOTS,
  MAX_DIFF_COMMENTS_PER_ROOT,
  normalizeDiffLineRange,
  reconcileDiffCommentsWithCatalog,
  totalDiffCommentsQuoteChars,
} from "./diffCommentModel";
export {
  buildDiffLinePickerCatalog,
  type DiffLinePickerCatalog,
  formatValidLineRangesSummary,
  getDiffPickerSideLines,
  resolveInitialLinePickerState,
  validateDiffLinePickerInput,
} from "./diffLinePickerModel";
