/**
 * Manages diff review line comments and annotation rendering for `CheckpointDiffPane`.
 */

import type { DiffLineAnnotation } from "@pierre/diffs";
import { type RefObject, useCallback, useMemo } from "react";
import {
  type CodeViewDiffAnnotation,
  renderDiffCommentAnnotation,
  useDiffLineComments,
} from "@/components/code-view";
import {
  buildCheckpointDiffCommentScopeKey,
  type DiffLineComment,
} from "@/lib/diff-comments";
import type { SelectionQuoteItem } from "@/lib/selection-quotes";

export function useCheckpointDiffComments(params: {
  rootKey: string | null | undefined;
  threadId: string;
  turnId: string;
  filePath: string;
  fileDiffs: Parameters<typeof useDiffLineComments>[0]["fileDiffs"];
  paneRef: RefObject<HTMLElement | null>;
  submittingDiffReview: boolean;
  canSendDiffReviewNow?: boolean;
  onSubmitDiffReview?: (commentScopeKey?: string) => void;
  onAddDiffReviewToDraft?: (commentScopeKey?: string) => void;
  onQuoteLineSelection?: (quote: SelectionQuoteItem) => boolean;
  onAddSingleCommentToDraft?: (comment: DiffLineComment) => Promise<boolean>;
  onSendSingleCommentNow?: (comment: DiffLineComment) => Promise<boolean>;
}) {
  const {
    rootKey,
    threadId,
    turnId,
    filePath,
    fileDiffs,
    paneRef,
    submittingDiffReview,
    canSendDiffReviewNow = true,
    onSubmitDiffReview,
    onAddDiffReviewToDraft,
    onQuoteLineSelection,
    onAddSingleCommentToDraft,
    onSendSingleCommentNow,
  } = params;

  const commentScopeKey = useMemo(
    () =>
      rootKey
        ? buildCheckpointDiffCommentScopeKey(rootKey, threadId, turnId)
        : null,
    [rootKey, threadId, turnId],
  );
  const handleSubmitReview = useMemo(
    () =>
      onSubmitDiffReview && commentScopeKey
        ? () => onSubmitDiffReview(commentScopeKey)
        : undefined,
    [commentScopeKey, onSubmitDiffReview],
  );
  const handleAddToDraft = useMemo(
    () =>
      onAddDiffReviewToDraft && commentScopeKey
        ? () => onAddDiffReviewToDraft(commentScopeKey)
        : undefined,
    [commentScopeKey, onAddDiffReviewToDraft],
  );
  const lineCommentsEnabled = Boolean(commentScopeKey && fileDiffs);
  const diffComments = useDiffLineComments({
    rootKey: commentScopeKey,
    filePath,
    fileDiffs,
    enabled: lineCommentsEnabled,
    paneRef,
    submitting: submittingDiffReview,
    onSubmitReview: handleSubmitReview,
    onQuoteSelection: onQuoteLineSelection,
    onAddCommentToDraft: onAddSingleCommentToDraft,
    onSendCommentNow: onSendSingleCommentNow,
  });
  const renderAnnotation = useCallback(
    (annotation: DiffLineAnnotation<CodeViewDiffAnnotation>) =>
      renderDiffCommentAnnotation(annotation, {
        onSave: diffComments.handleSaveComment,
        onCancel: diffComments.handleCancelComposer,
        onEdit: diffComments.handleEditComment,
        onDelete: diffComments.handleDeleteComment,
        onQuoteSelection: diffComments.handleQuoteSelection,
        onAddToDraft: diffComments.handleAddCommentToDraft,
        onSendNow: diffComments.handleSendCommentNow,
        canSendNow: canSendDiffReviewNow,
      }),
    [
      canSendDiffReviewNow,
      diffComments.handleAddCommentToDraft,
      diffComments.handleCancelComposer,
      diffComments.handleDeleteComment,
      diffComments.handleEditComment,
      diffComments.handleQuoteSelection,
      diffComments.handleSaveComment,
      diffComments.handleSendCommentNow,
    ],
  );

  return {
    lineCommentsEnabled,
    handleSubmitReview,
    handleAddToDraft,
    diffComments,
    renderAnnotation,
  };
}
