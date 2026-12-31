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
import { buildCheckpointDiffCommentScopeKey } from "@/lib/diff-comments";

export function useCheckpointDiffComments(params: {
  rootKey: string | null | undefined;
  threadId: string;
  turnId: string;
  filePath: string;
  fileDiffs: Parameters<typeof useDiffLineComments>[0]["fileDiffs"];
  paneRef: RefObject<HTMLElement | null>;
  codeViewerRef?: Parameters<typeof useDiffLineComments>[0]["codeViewerRef"];
  submittingDiffReview: boolean;
  onSubmitDiffReview?: (commentScopeKey?: string) => void;
}) {
  const {
    rootKey,
    threadId,
    turnId,
    filePath,
    fileDiffs,
    paneRef,
    codeViewerRef,
    submittingDiffReview,
    onSubmitDiffReview,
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
  const lineCommentsEnabled = Boolean(commentScopeKey && fileDiffs);
  const diffComments = useDiffLineComments({
    rootKey: commentScopeKey,
    filePath,
    fileDiffs,
    enabled: lineCommentsEnabled,
    paneRef,
    codeViewerRef,
    submitting: submittingDiffReview,
    onSubmitReview: handleSubmitReview,
  });
  const renderAnnotation = useCallback(
    (annotation: DiffLineAnnotation<CodeViewDiffAnnotation>) =>
      renderDiffCommentAnnotation(annotation, {
        onSave: diffComments.handleSaveComment,
        onCancel: diffComments.handleCancelComposer,
        onEdit: diffComments.handleEditComment,
        onDelete: diffComments.handleDeleteComment,
      }),
    [
      diffComments.handleCancelComposer,
      diffComments.handleDeleteComment,
      diffComments.handleEditComment,
      diffComments.handleSaveComment,
    ],
  );

  return {
    lineCommentsEnabled,
    handleSubmitReview,
    diffComments,
    renderAnnotation,
  };
}
