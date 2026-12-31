/**
 * Shell-level batch submission coordinator for inline diff line comments.
 * Submits all pending comments for the active execution root as one structured `pamu-quote` turn
 * to the active thread (clearing comments only on confirmed send) or queues them into the workspace
 * Home composer quote scope when no thread is open.
 */
import {
  MAX_SELECTION_QUOTES_PER_TURN,
  MAX_SELECTION_QUOTES_TOTAL_CHARS,
  type Thread,
} from "@pamu/contracts";
import type { TFunction } from "i18next";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  submitComposerTurn,
  threadSubmitRegistry,
} from "@/features/threads/submission";
import { buildDiffReviewSubmissionPayload } from "@/lib/diff-comments";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import {
  appToast,
  homeQuoteScope,
  useDiffCommentStore,
  useNavigationStore,
  useSelectionQuoteStore,
} from "@/state";

export type DiffReviewSubmissionOutcome =
  | { status: "empty" }
  | { status: "blocked" }
  | { status: "sent"; count: number }
  | { status: "queued"; count: number }
  | { status: "failed"; message: string };

export interface SubmitDiffReviewCommentsParams {
  executionRoot: ExecutionRootContext | null;
  commentScopeKey?: string | null;
  activeThread: Thread | null;
  t: TFunction;
  onSubmittingChange?: (submitting: boolean) => void;
  submitTurn?: typeof submitComposerTurn;
}

import { isThreadWritable } from "@/lib/utils";

// Queues pending diff comments into the workspace-scoped Home composer atomically after checking capacity.
function queueDiffCommentsToHomeComposer(params: {
  rootKey: string;
  workspaceId: string;
  commentIds: readonly string[];
  quotes: ReturnType<typeof buildDiffReviewSubmissionPayload>["quotes"];
  truncatedCount: number;
  t: TFunction;
}): DiffReviewSubmissionOutcome {
  const { rootKey, workspaceId, commentIds, quotes, truncatedCount, t } =
    params;
  const scopeId = homeQuoteScope(workspaceId);
  const quoteStore = useSelectionQuoteStore.getState();
  const commentStore = useDiffCommentStore.getState();
  const existing = quoteStore.quotesByScope[scopeId] ?? [];

  if (existing.length + quotes.length > MAX_SELECTION_QUOTES_PER_TURN) {
    const message = t("diffComments.errorCountLimit", {
      max: MAX_SELECTION_QUOTES_PER_TURN,
    });
    appToast.error(message);
    return { status: "failed", message };
  }

  const existingChars = existing.reduce((sum, q) => sum + q.text.length, 0);
  const addedChars = quotes.reduce((sum, q) => sum + q.text.length, 0);
  if (existingChars + addedChars > MAX_SELECTION_QUOTES_TOTAL_CHARS) {
    const message = t("diffComments.errorTotalLimit");
    appToast.error(message);
    return { status: "failed", message };
  }

  const queuedIds: string[] = [];
  for (let index = 0; index < quotes.length; index += 1) {
    const quote = quotes[index];
    const commentId = commentIds[index];
    if (!quote) continue;
    const result = quoteStore.appendQuote(scopeId, quote);
    if (!result.ok) {
      for (const addedQuote of quotes.slice(0, index)) {
        quoteStore.removeQuote(scopeId, addedQuote.id);
      }
      const message =
        result.reason === "count_limit"
          ? t("diffComments.errorCountLimit", {
              max: MAX_SELECTION_QUOTES_PER_TURN,
            })
          : t("diffComments.errorTotalLimit");
      appToast.error(message);
      return { status: "failed", message };
    }
    if (commentId) {
      queuedIds.push(commentId);
    }
  }

  commentStore.deleteComments(rootKey, queuedIds);
  useNavigationStore.getState().startNewThread(workspaceId);
  appToast.info(
    truncatedCount > 0
      ? t("diffComments.truncatedHomeNotice", {
          queued: queuedIds.length,
          omitted: truncatedCount,
        })
      : t("diffComments.queuedToHomeNotice", { count: queuedIds.length }),
  );
  return { status: "queued", count: queuedIds.length };
}

// Headless batch submission entrypoint for pending inline diff comments under `executionRoot`.
export async function submitDiffReviewComments({
  executionRoot,
  commentScopeKey,
  activeThread,
  t,
  onSubmittingChange,
  submitTurn = submitComposerTurn,
}: SubmitDiffReviewCommentsParams): Promise<DiffReviewSubmissionOutcome> {
  if (!executionRoot) return { status: "empty" };
  const bucketKey = commentScopeKey ?? executionRoot.rootKey;
  const comments =
    useDiffCommentStore.getState().commentsByRoot[bucketKey] ?? [];
  if (comments.length === 0) return { status: "empty" };

  const payload = buildDiffReviewSubmissionPayload(
    comments,
    t("diffComments.reviewTurnHeader"),
  );
  if (payload.quotes.length === 0) return { status: "empty" };

  if (!activeThread) {
    return queueDiffCommentsToHomeComposer({
      rootKey: bucketKey,
      workspaceId: executionRoot.workspaceId,
      commentIds: payload.includedCommentIds,
      quotes: payload.quotes,
      truncatedCount: payload.truncatedCount,
      t,
    });
  }

  if (!isThreadWritable(activeThread)) {
    appToast.error(t("diffComments.errorThreadReadOnly"));
    return { status: "blocked" };
  }

  const fallbackError = t("diffComments.errorSubmitFailed");
  const result = await submitTurn({
    canSubmit: true,
    guard: threadSubmitRegistry.get(activeThread.id),
    workspacePath: activeThread.worktreePath ?? activeThread.workspace,
    workspaceId: activeThread.workspaceId,
    worktreePath: activeThread.worktreePath,
    explicitQuotes: payload.quotes,
    persistExecutionDefaults: false,
    execution: {
      instanceId: activeThread.instanceId,
      permissionMode: activeThread.permissionMode,
      modelId: activeThread.modelId,
      reasoningEffort: activeThread.reasoningEffort,
    },
    readSnapshot: () => ({
      prompt: payload.visiblePrompt,
      references: [],
      skills: [],
      richDraft: null,
    }),
    readReadyAttachments: () => [],
    applyReferenceValidations: () => 0,
    resolveTargetThreadId: async () => activeThread.id,
    onSubmittingChange: (submitting) => onSubmittingChange?.(submitting),
    onBeforeSend: () => {},
    onSuccess: () => {},
    onFailure: () => {},
    fallbackError,
  });

  if (result.status === "sent") {
    useDiffCommentStore
      .getState()
      .deleteComments(bucketKey, payload.includedCommentIds);
    appToast.info(
      payload.truncatedCount > 0
        ? t("diffComments.truncatedReviewNotice", {
            sent: payload.quotes.length,
            omitted: payload.truncatedCount,
          })
        : t("diffComments.sentReviewNotice", { count: payload.quotes.length }),
    );
    return { status: "sent", count: payload.quotes.length };
  }

  if (result.status === "failed") {
    const message = result.message || fallbackError;
    appToast.error(message);
    return { status: "failed", message };
  }

  return { status: "blocked" };
}

// React hook binding `submitDiffReviewComments` to the active execution root and active thread.
export function useDiffReviewSubmission(params: {
  activeExecutionRoot: ExecutionRootContext | null;
  activeThread: Thread | null;
}) {
  const { activeExecutionRoot, activeThread } = params;
  const { t } = useTranslation();
  const [submittingDiffReview, setSubmittingDiffReview] = useState(false);
  const submittingRef = useRef(false);

  const handleSubmitDiffReview = useCallback(
    (commentScopeKey?: string) => {
      if (submittingRef.current) return;
      submittingRef.current = true;
      void submitDiffReviewComments({
        executionRoot: activeExecutionRoot,
        commentScopeKey,
        activeThread,
        t,
        onSubmittingChange: setSubmittingDiffReview,
      }).finally(() => {
        submittingRef.current = false;
        setSubmittingDiffReview(false);
      });
    },
    [activeExecutionRoot, activeThread, t],
  );

  return {
    submittingDiffReview,
    handleSubmitDiffReview,
  };
}
