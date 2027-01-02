/**
 * Shell-level submission coordinator for unified inline file and diff comments.
 * Supports three submission intents across active threads and Home drafts:
 * 1) One-click empty-body line quoting directly into the active composer quote strip;
 * 2) Adding pending (or single inline) comments into the composer draft quote strip;
 * 3) Immediate turn submission (clearing store comments only on confirmed send).
 */
import {
  MAX_SELECTION_QUOTE_CHARS,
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
import {
  buildDiffReviewSubmissionPayload,
  type DiffLineComment,
} from "@/lib/diff-comments";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import type { SelectionQuoteItem } from "@/lib/selection-quotes";
import { isThreadWritable } from "@/lib/utils";
import {
  appToast,
  homeQuoteScope,
  useDiffCommentStore,
  useNavigationStore,
  useSelectionQuoteStore,
} from "@/state";

export type DiffReviewSubmissionMode = "send" | "draft";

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
  mode?: DiffReviewSubmissionMode;
  comments?: readonly DiffLineComment[];
  t: TFunction;
  onSubmittingChange?: (submitting: boolean) => void;
  submitTurn?: typeof submitComposerTurn;
}

export interface QuoteLineSelectionParams {
  executionRoot: ExecutionRootContext | null;
  activeThread: Thread | null;
  quote: SelectionQuoteItem;
  t: TFunction;
}

// Appends a one-click line-range code quote directly into the active composer without creating a comment record.
export function quoteLineSelectionToComposer({
  executionRoot,
  activeThread,
  quote,
  t,
}: QuoteLineSelectionParams): boolean {
  if (activeThread && !isThreadWritable(activeThread)) {
    appToast.error(t("diffComments.errorThreadReadOnly"));
    return false;
  }
  const quoteStore = useSelectionQuoteStore.getState();
  const targetScope = activeThread
    ? quoteStore.resolveTargetQuoteScope(activeThread.id)
    : executionRoot
      ? homeQuoteScope(executionRoot.workspaceId)
      : null;
  if (!targetScope) return false;

  const result = quoteStore.appendQuote(targetScope, quote);
  if (!result.ok) {
    const message =
      result.reason === "count_limit"
        ? t("diffComments.errorCountLimit", {
            max: MAX_SELECTION_QUOTES_PER_TURN,
          })
        : result.reason === "single_limit"
          ? t("diffComments.errorSingleQuoteLimit", {
              max: MAX_SELECTION_QUOTE_CHARS,
            })
          : t("diffComments.errorTotalLimit");
    appToast.error(message);
    return false;
  }

  if (!activeThread && executionRoot) {
    useNavigationStore.getState().startNewThread(executionRoot.workspaceId);
  }
  appToast.info(t("diffComments.quotedLinesNotice"));
  return true;
}

// Queues inline comments atomically into the target thread or Home composer quote strip.
function queueDiffCommentsToComposer(params: {
  bucketKey: string;
  clearFromStore: boolean;
  workspaceId: string;
  activeThread: Thread | null;
  commentIds: readonly string[];
  quotes: ReturnType<typeof buildDiffReviewSubmissionPayload>["quotes"];
  truncatedCount: number;
  t: TFunction;
}): DiffReviewSubmissionOutcome {
  const {
    bucketKey,
    clearFromStore,
    workspaceId,
    activeThread,
    commentIds,
    quotes,
    truncatedCount,
    t,
  } = params;
  if (activeThread && !isThreadWritable(activeThread)) {
    appToast.error(t("diffComments.errorThreadReadOnly"));
    return { status: "blocked" };
  }

  const quoteStore = useSelectionQuoteStore.getState();
  const scopeId = activeThread
    ? quoteStore.resolveTargetQuoteScope(activeThread.id)
    : homeQuoteScope(workspaceId);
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

  if (clearFromStore) {
    useDiffCommentStore.getState().deleteComments(bucketKey, queuedIds);
  }
  if (!activeThread) {
    useNavigationStore.getState().startNewThread(workspaceId);
  }
  const queuedKey = activeThread
    ? "diffComments.queuedToDraftNotice"
    : "diffComments.queuedToHomeNotice";
  const truncatedKey = activeThread
    ? "diffComments.truncatedDraftNotice"
    : "diffComments.truncatedHomeNotice";
  appToast.info(
    truncatedCount > 0
      ? t(truncatedKey, { queued: queuedIds.length, omitted: truncatedCount })
      : t(queuedKey, { count: queuedIds.length }),
  );
  return { status: "queued", count: queuedIds.length };
}

// Headless submission entrypoint supporting draft queueing and immediate turn sending.
export async function submitDiffReviewComments({
  executionRoot,
  commentScopeKey,
  activeThread,
  mode = "send",
  comments: explicitComments,
  t,
  onSubmittingChange,
  submitTurn = submitComposerTurn,
}: SubmitDiffReviewCommentsParams): Promise<DiffReviewSubmissionOutcome> {
  if (!executionRoot) return { status: "empty" };
  const bucketKey = commentScopeKey ?? executionRoot.rootKey;
  const clearFromStore = explicitComments === undefined;
  const comments =
    explicitComments ??
    useDiffCommentStore.getState().commentsByRoot[bucketKey] ??
    [];
  if (comments.length === 0) return { status: "empty" };

  const payload = buildDiffReviewSubmissionPayload(
    comments,
    t("diffComments.reviewTurnHeader"),
  );
  if (payload.quotes.length === 0) return { status: "empty" };

  if (mode === "draft" || !activeThread) {
    return queueDiffCommentsToComposer({
      bucketKey,
      clearFromStore,
      workspaceId: executionRoot.workspaceId,
      activeThread,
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
    if (clearFromStore) {
      useDiffCommentStore
        .getState()
        .deleteComments(bucketKey, payload.includedCommentIds);
    }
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

// React hook binding three-state inline comment submission to the active root and thread.
export function useDiffReviewSubmission(params: {
  activeExecutionRoot: ExecutionRootContext | null;
  activeThread: Thread | null;
}) {
  const { activeExecutionRoot, activeThread } = params;
  const { t } = useTranslation();
  const [submittingDiffReview, setSubmittingDiffReview] = useState(false);
  const submittingRef = useRef(false);

  const runSubmission = useCallback(
    (
      options: Pick<
        SubmitDiffReviewCommentsParams,
        "commentScopeKey" | "mode" | "comments"
      > & { executionRoot?: ExecutionRootContext | null },
    ): Promise<DiffReviewSubmissionOutcome> => {
      if (submittingRef.current) return Promise.resolve({ status: "blocked" });
      submittingRef.current = true;
      return submitDiffReviewComments({
        executionRoot: options.executionRoot ?? activeExecutionRoot,
        commentScopeKey: options.commentScopeKey,
        activeThread,
        mode: options.mode,
        comments: options.comments,
        t,
        onSubmittingChange: setSubmittingDiffReview,
      }).finally(() => {
        submittingRef.current = false;
        setSubmittingDiffReview(false);
      });
    },
    [activeExecutionRoot, activeThread, t],
  );

  const handleSubmitDiffReview = useCallback(
    (commentScopeKey?: string, executionRoot?: ExecutionRootContext | null) => {
      void runSubmission({ commentScopeKey, mode: "send", executionRoot });
    },
    [runSubmission],
  );

  const handleAddDiffReviewToDraft = useCallback(
    (commentScopeKey?: string, executionRoot?: ExecutionRootContext | null) => {
      void runSubmission({ commentScopeKey, mode: "draft", executionRoot });
    },
    [runSubmission],
  );

  const handleQuoteLineSelection = useCallback(
    (
      quote: SelectionQuoteItem,
      executionRoot?: ExecutionRootContext | null,
    ): boolean =>
      quoteLineSelectionToComposer({
        executionRoot: executionRoot ?? activeExecutionRoot,
        activeThread,
        quote,
        t,
      }),
    [activeExecutionRoot, activeThread, t],
  );

  const handleAddSingleCommentToDraft = useCallback(
    async (
      comment: DiffLineComment,
      executionRoot?: ExecutionRootContext | null,
    ): Promise<boolean> => {
      const outcome = await runSubmission({
        executionRoot,
        mode: "draft",
        comments: [comment],
      });
      return outcome.status === "queued";
    },
    [runSubmission],
  );

  const handleSendSingleCommentNow = useCallback(
    async (
      comment: DiffLineComment,
      executionRoot?: ExecutionRootContext | null,
    ): Promise<boolean> => {
      const outcome = await runSubmission({
        executionRoot,
        mode: "send",
        comments: [comment],
      });
      return outcome.status === "sent" || outcome.status === "queued";
    },
    [runSubmission],
  );

  return {
    submittingDiffReview,
    canSendDiffReviewNow: Boolean(activeThread),
    handleSubmitDiffReview,
    handleAddDiffReviewToDraft,
    handleQuoteLineSelection,
    handleAddSingleCommentToDraft,
    handleSendSingleCommentNow,
  };
}
