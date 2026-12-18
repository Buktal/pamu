/**
 * Coordinator docking pending approval and multi-question interaction cards above the composer.
 * Enforces per-request duplicate-click locking, bounded question-draft retention, and graceful stale-request settlement.
 */

import type { InteractionReply, InteractionRequest } from "@pamu/contracts";
import { Info, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { respondInteraction } from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { extractErrorMessage } from "@/i18n";
import { ApprovalInteractionCard } from "./ApprovalInteractionCard";
import {
  InteractionResponseGuard,
  isStaleInteractionError,
  type QuestionRequestDraft,
} from "./interactionModel";
import { QuestionInteractionCard } from "./QuestionInteractionCard";
import { useQuestionDraftStore } from "./questionDraftStore";

interface InteractionDockProps {
  threadId: string;
  requests: readonly InteractionRequest[];
  snapshotHydrated: boolean;
  /** Optional lifted expired-request handler so 5s notices survive dock unmount on request settlement. */
  onInteractionExpired?: () => void;
}

const EMPTY_QUESTION_DRAFT: QuestionRequestDraft = {};

// Docks the front pending interaction request above the composer and settles expired or duplicate replies cleanly.
export function InteractionDock({
  threadId,
  requests,
  snapshotHydrated,
  onInteractionExpired,
}: InteractionDockProps) {
  const { t } = useTranslation();
  const activeRequest = requests[0] ?? null;
  const activeRequestId = activeRequest?.id ?? null;

  const questionDraft = useQuestionDraftStore((state) =>
    activeRequestId
      ? (state.drafts[activeRequestId]?.answers ?? EMPTY_QUESTION_DRAFT)
      : EMPTY_QUESTION_DRAFT,
  );
  const setQuestionDraft = useQuestionDraftStore(
    (state) => state.setQuestionDraft,
  );
  const clearQuestionDraft = useQuestionDraftStore(
    (state) => state.clearQuestionDraft,
  );
  const pruneThreadClosedDrafts = useQuestionDraftStore(
    (state) => state.pruneThreadClosedDrafts,
  );

  const guardRef = useRef(new InteractionResponseGuard());
  const [submittingRequestId, setSubmittingRequestId] = useState<string | null>(
    null,
  );
  const [responseError, setResponseError] = useState<{
    requestId: string;
    message: string;
  } | null>(null);
  const [expiredNoticeVisible, setExpiredNoticeVisible] = useState(false);

  // Prunes cached question drafts for this thread once its authoritative snapshot confirms those requests closed.
  useEffect(() => {
    if (!snapshotHydrated) return;
    pruneThreadClosedDrafts(
      threadId,
      requests.map((request) => request.id),
    );
  }, [pruneThreadClosedDrafts, requests, snapshotHydrated, threadId]);

  // Auto-clears the transient expired-request notice after a short calm interval.
  useEffect(() => {
    if (!expiredNoticeVisible) return;
    const timer = window.setTimeout(() => setExpiredNoticeVisible(false), 5000);
    return () => window.clearTimeout(timer);
  }, [expiredNoticeVisible]);

  // Submits one interaction reply guarded against rapid duplicate clicks and stale-request errors.
  const handleRespond = async (requestId: string, reply: InteractionReply) => {
    const guard = guardRef.current;
    if (!guard.begin(requestId)) return;

    setSubmittingRequestId(requestId);
    setResponseError(null);
    try {
      await respondInteraction({ threadId, requestId, reply });
      clearQuestionDraft(requestId);
    } catch (error) {
      if (isStaleInteractionError(error)) {
        clearQuestionDraft(requestId);
        if (onInteractionExpired) {
          onInteractionExpired();
        } else {
          setExpiredNoticeVisible(true);
        }
        void threadProjectionStore.getState().syncActiveThreadSnapshot();
      } else {
        setResponseError({
          requestId,
          message:
            extractErrorMessage(error) || t("errors.respondInteractionFailed"),
        });
      }
    } finally {
      guard.finish(requestId);
      setSubmittingRequestId((current) =>
        current === requestId ? null : current,
      );
    }
  };

  if (!activeRequest && !expiredNoticeVisible) {
    return null;
  }

  return (
    <div data-interaction-dock="true" className="shrink-0 px-6 pb-5">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-2">
        {expiredNoticeVisible && (
          <StatusAlert
            tone="neutral"
            density="compact"
            icon={<Info className="text-info" />}
            description={t("thread.interactionExpiredNotice")}
            className="rounded-xl text-muted-foreground"
            action={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("errors.dismiss")}
                onClick={() => setExpiredNoticeVisible(false)}
                className="size-5 text-muted-foreground"
              >
                <X />
              </Button>
            }
          />
        )}

        {activeRequest &&
          (activeRequest.kind === "approval" ? (
            <ApprovalInteractionCard
              key={activeRequest.id}
              request={activeRequest}
              queueCount={requests.length}
              submitting={submittingRequestId === activeRequest.id}
              errorMessage={
                responseError?.requestId === activeRequest.id
                  ? responseError.message
                  : null
              }
              onRespond={(reply) => void handleRespond(activeRequest.id, reply)}
            />
          ) : (
            <QuestionInteractionCard
              key={activeRequest.id}
              request={activeRequest}
              queueCount={requests.length}
              draft={questionDraft}
              submitting={submittingRequestId === activeRequest.id}
              errorMessage={
                responseError?.requestId === activeRequest.id
                  ? responseError.message
                  : null
              }
              onDraftChange={(nextDraft) =>
                setQuestionDraft(threadId, activeRequest.id, nextDraft)
              }
              onRespond={(reply) => void handleRespond(activeRequest.id, reply)}
            />
          ))}
      </div>
    </div>
  );
}
