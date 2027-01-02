/**
 * Coordinator docking pending approval and multi-question interaction cards above the composer.
 * Enforces per-request duplicate-click locking, bounded question-draft retention, and graceful stale-request settlement.
 */

import type { InteractionRequest } from "@pamu/contracts";
import { Info, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { ApprovalInteractionCard } from "./ApprovalInteractionCard";
import type { QuestionRequestDraft } from "./interactionModel";
import { QuestionInteractionCard } from "./QuestionInteractionCard";
import { useQuestionDraftStore } from "./questionDraftStore";
import {
  useInteractionSubmissionController,
  usePruneClosedQuestionDrafts,
} from "./useInteractionLifecycle";

interface InteractionDockProps {
  threadId: string;
  requests: readonly InteractionRequest[];
  snapshotHydrated: boolean;
  /** Execution root or workspace path used when saving workspace-scoped command rules. */
  workspacePath?: string | null;
  /** Optional compact padding used when mounted inside right-pane SideChat. */
  compact?: boolean;
  /** Optional lifted expired-request handler so 5s notices survive dock unmount on request settlement. */
  onInteractionExpired?: () => void;
}

const EMPTY_QUESTION_DRAFT: QuestionRequestDraft = {};

// Docks the front pending interaction request above the composer and settles expired or duplicate replies cleanly.
export function InteractionDock({
  threadId,
  requests,
  snapshotHydrated,
  workspacePath,
  compact = false,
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
  usePruneClosedQuestionDrafts(threadId, requests, snapshotHydrated);

  const {
    trimmedWorkspacePath,
    submittingRequestId,
    responseError,
    expiredNoticeVisible,
    setExpiredNoticeVisible,
    handleRespond,
    handleSaveCommandRule,
  } = useInteractionSubmissionController({
    threadId,
    requests,
    workspacePath,
    onInteractionExpired,
  });

  if (!activeRequest && !expiredNoticeVisible) {
    return null;
  }

  return (
    <div
      data-interaction-dock="true"
      className={compact ? "shrink-0 px-2.5 pb-2.5" : "shrink-0 px-6 pb-4"}
    >
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-2">
        {expiredNoticeVisible && (
          <StatusAlert
            tone="neutral"
            density="compact"
            icon={<Info className="text-info-surface-foreground" />}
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
              compact={compact}
              errorMessage={
                responseError?.requestId === activeRequest.id
                  ? responseError.message
                  : null
              }
              onRespond={(reply) =>
                void handleRespond(activeRequest.id, reply, {
                  generationId: activeRequest.generationId ?? null,
                  actionId: activeRequest.actionId ?? null,
                })
              }
              onSaveCommandRule={
                trimmedWorkspacePath !== null
                  ? (effect, pattern, reply) =>
                      void handleSaveCommandRule(
                        activeRequest.id,
                        effect,
                        pattern,
                        reply,
                        {
                          generationId: activeRequest.generationId ?? null,
                          actionId: activeRequest.actionId ?? null,
                        },
                      )
                  : undefined
              }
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
              onRespond={(reply) =>
                void handleRespond(activeRequest.id, reply, {
                  generationId: activeRequest.generationId ?? null,
                  actionId: activeRequest.actionId ?? null,
                })
              }
            />
          ))}
      </div>
    </div>
  );
}
