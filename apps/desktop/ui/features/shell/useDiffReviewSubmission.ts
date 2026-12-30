/**
 * Shell-level batch submission coordinator for inline diff line comments.
 * Submits all pending comments for the active execution root as one structured `pamu-quote` turn
 * to the active thread (clearing comments only on confirmed send) or queues them into the workspace
 * Home composer quote scope when no thread is open.
 */
import type { Thread } from "@pamu/contracts";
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
  activeThread: Thread | null;
  t: TFunction;
  onSubmittingChange?: (submitting: boolean) => void;
  submitTurn?: typeof submitComposerTurn;
}

// Checks whether an active thread can accept a new user turn.
function isThreadReadOnlyForReview(thread: Thread): boolean {
  return (
    thread.archivedAt !== null ||
    thread.instanceDeleted ||
    !thread.executionRootAvailable
  );
}

// Queues pending diff comments into the workspace-scoped Home composer when no thread is active.
function queueDiffCommentsToHomeComposer(params: {
  rootKey: string;
  workspaceId: string;
  commentIds: readonly string[];
  quotes: ReturnType<typeof buildDiffReviewSubmissionPayload>["quotes"];
  t: TFunction;
}): DiffReviewSubmissionOutcome {
  const { rootKey, workspaceId, commentIds, quotes, t } = params;
  const scopeId = homeQuoteScope(workspaceId);
  const quoteStore = useSelectionQuoteStore.getState();
  const commentStore = useDiffCommentStore.getState();
  let queuedCount = 0;
  let failureReason: "count_limit" | "total_limit" | null = null;

  for (let index = 0; index < quotes.length; index += 1) {
    const quote = quotes[index];
    const commentId = commentIds[index];
    if (!quote) continue;
    const result = quoteStore.appendQuote(scopeId, quote);
    if (result.ok) {
      queuedCount += 1;
      if (commentId) {
        commentStore.deleteComment(rootKey, commentId);
      }
      continue;
    }
    failureReason =
      result.reason === "count_limit" ? "count_limit" : "total_limit";
    break;
  }

  if (queuedCount > 0) {
    useNavigationStore.getState().startNewThread(workspaceId);
  }

  if (failureReason) {
    const message =
      failureReason === "count_limit"
        ? t("diffComments.errorCountLimit", { max: quotes.length })
        : t("diffComments.errorTotalLimit");
    appToast.error(message);
    return { status: "failed", message };
  }

  commentStore.clearRootComments(rootKey);
  appToast.info(t("diffComments.queuedToHomeNotice", { count: queuedCount }));
  return { status: "queued", count: queuedCount };
}

// Headless batch submission entrypoint for pending inline diff comments under `executionRoot`.
export async function submitDiffReviewComments({
  executionRoot,
  activeThread,
  t,
  onSubmittingChange,
  submitTurn = submitComposerTurn,
}: SubmitDiffReviewCommentsParams): Promise<DiffReviewSubmissionOutcome> {
  if (!executionRoot) return { status: "empty" };
  const rootKey = executionRoot.rootKey;
  const comments = useDiffCommentStore.getState().commentsByRoot[rootKey] ?? [];
  if (comments.length === 0) return { status: "empty" };

  const payload = buildDiffReviewSubmissionPayload(
    comments,
    t("diffComments.reviewTurnHeader"),
  );
  if (payload.quotes.length === 0) return { status: "empty" };

  if (!activeThread) {
    return queueDiffCommentsToHomeComposer({
      rootKey,
      workspaceId: executionRoot.workspaceId,
      commentIds: comments.map((item) => item.id),
      quotes: payload.quotes,
      t,
    });
  }

  if (isThreadReadOnlyForReview(activeThread)) {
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
    useDiffCommentStore.getState().clearRootComments(rootKey);
    appToast.info(
      t("diffComments.sentReviewNotice", { count: payload.quotes.length }),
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

  const handleSubmitDiffReview = useCallback(() => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    void submitDiffReviewComments({
      executionRoot: activeExecutionRoot,
      activeThread,
      t,
      onSubmittingChange: setSubmittingDiffReview,
    }).finally(() => {
      submittingRef.current = false;
      setSubmittingDiffReview(false);
    });
  }, [activeExecutionRoot, activeThread, t]);

  return {
    submittingDiffReview,
    handleSubmitDiffReview,
  };
}
