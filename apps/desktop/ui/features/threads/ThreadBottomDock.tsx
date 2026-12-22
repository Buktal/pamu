/**
 * Unified bottom dock orchestrator for ThreadView.
 * Renders the centered 32px status capsule bar (execution plan, Git changes, and future active subagents),
 * keeps `QueuedFollowupsStrip` visible above blocking interactions, and animates a shared bottom slot
 * between bounded scrollable `InteractionDock` cards and `ThreadComposerArea` with automatic focus restore.
 */

import type { ExecutionPlan, InteractionRequest, Turn } from "@pamu/contracts";
import { Info, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusCapsuleGroup } from "@/components/status-capsule";
import {
  QueuedFollowupsStrip,
  QueuedTurnBanner,
} from "@/features/threads/composer";
import {
  PendingHandoffPreviewDivider,
  type PendingProviderSwitchDraft,
} from "@/features/threads/provider-switch";
import { InteractionDock } from "./interactions/InteractionDock";
import { useQuestionDraftStore } from "./interactions/questionDraftStore";
import { appendDismissedFailureTurnId } from "./submission/useComposerBannerDismissals";
import {
  ThreadComposerArea,
  type ThreadComposerAreaProps,
} from "./ThreadComposerArea";
import { ExecutionPlanCapsule } from "./turn/ExecutionPlanCapsule";

/** Shared bottom-dock enter/exit motion durations in seconds. */
export const THREAD_BOTTOM_DOCK_ENTER_SEC = 0.26;
export const THREAD_BOTTOM_DOCK_EXIT_SEC = 0.18;

const DOCK_EASE: readonly [number, number, number, number] = [0.23, 1, 0.32, 1];

export interface ThreadBottomDockProps {
  threadId: string;
  pendingRequests: readonly InteractionRequest[];
  snapshotHydrated: boolean;
  executionPlan: ExecutionPlan | null;
  showExecutionPlanCapsule: boolean;
  showComposerGitPill: boolean;
  composerGitSlot?: ReactNode;
  activeSubagentsSlot?: ReactNode;
  activeTurn: Turn | null;
  pendingSwitchDraft: PendingProviderSwitchDraft | null;
  sourceProviderLabel: string;
  composerProps: ThreadComposerAreaProps;
}

// Coordinates status capsules, persistent follow-up queue strip, and animated interaction/composer bottom slot.
export function ThreadBottomDock({
  threadId,
  pendingRequests,
  snapshotHydrated,
  executionPlan,
  showExecutionPlanCapsule,
  showComposerGitPill,
  composerGitSlot,
  activeSubagentsSlot,
  activeTurn,
  pendingSwitchDraft,
  sourceProviderLabel,
  composerProps,
}: ThreadBottomDockProps) {
  const { t } = useTranslation();
  const prefersReducedMotion = useReducedMotion();
  const { activity, exitSettling, followupQueue, composerEditorRef } =
    composerProps;
  const showingInteraction = activity.composerMode === "hidden_by_interaction";
  const wasShowingInteractionRef = useRef(showingInteraction);
  const pendingFocusRestoreRef = useRef(false);
  const focusFrameRef = useRef<number | null>(null);
  const pruneThreadClosedDrafts = useQuestionDraftStore(
    (state) => state.pruneThreadClosedDrafts,
  );
  const [expiredNoticeVisible, setExpiredNoticeVisible] = useState(false);
  const [dismissedFailureTurnIds, setDismissedFailureTurnIds] = useState<
    string[]
  >([]);
  const [dismissedReminderThreadId, setDismissedReminderThreadId] = useState<
    string | null
  >(null);

  const cancelPendingFocusFrame = useCallback(() => {
    if (focusFrameRef.current !== null) {
      cancelAnimationFrame(focusFrameRef.current);
      focusFrameRef.current = null;
    }
  }, []);

  const restoreComposerFocus = useCallback(() => {
    if (!pendingFocusRestoreRef.current) return;
    if (showingInteraction || !activity.composerEditable) {
      pendingFocusRestoreRef.current = false;
      cancelPendingFocusFrame();
      return;
    }
    const editor = composerEditorRef?.current;
    if (!editor) return;
    pendingFocusRestoreRef.current = false;
    cancelPendingFocusFrame();
    focusFrameRef.current = requestAnimationFrame(() => {
      focusFrameRef.current = null;
      composerEditorRef?.current?.focus();
    });
  }, [
    activity.composerEditable,
    cancelPendingFocusFrame,
    composerEditorRef,
    showingInteraction,
  ]);

  // Cancels any queued focus frame on unmount.
  useEffect(() => cancelPendingFocusFrame, [cancelPendingFocusFrame]);

  // Prunes stale question drafts whenever the authoritative thread snapshot confirms requests closed.
  useEffect(() => {
    if (!activity.showInteractionDock || !snapshotHydrated) return;
    pruneThreadClosedDrafts(
      threadId,
      pendingRequests.map((request) => request.id),
    );
  }, [
    activity.showInteractionDock,
    pendingRequests,
    pruneThreadClosedDrafts,
    snapshotHydrated,
    threadId,
  ]);

  // Auto-clears the transient 5s expired-interaction notice even after InteractionDock unmounts.
  useEffect(() => {
    if (!expiredNoticeVisible) return;
    const timer = window.setTimeout(() => setExpiredNoticeVisible(false), 5000);
    return () => window.clearTimeout(timer);
  }, [expiredNoticeVisible]);

  // Arms composer focus restoration when leaving interaction mode and disarms it on re-entry or disable.
  useEffect(() => {
    const wasShowing = wasShowingInteractionRef.current;
    wasShowingInteractionRef.current = showingInteraction;
    if (showingInteraction || !activity.composerEditable) {
      pendingFocusRestoreRef.current = false;
      cancelPendingFocusFrame();
      return;
    }
    if (wasShowing) {
      pendingFocusRestoreRef.current = true;
    }
  }, [activity.composerEditable, cancelPendingFocusFrame, showingInteraction]);

  const showCapsules =
    showExecutionPlanCapsule ||
    showComposerGitPill ||
    Boolean(activeSubagentsSlot);

  const hasQueuedFollowups = Boolean(
    followupQueue && followupQueue.items.length > 0,
  );

  const motionInitial = prefersReducedMotion
    ? false
    : { opacity: 0, y: 32, scale: 0.96 };
  const motionExit = prefersReducedMotion
    ? { opacity: 1, y: 0, scale: 1 }
    : { opacity: 0, y: 32, scale: 0.97 };

  return (
    <div data-testid="thread-bottom-dock" className="shrink-0">
      {showCapsules && (
        <div
          data-testid="execution-plan-dock"
          className="@container/plan-dock shrink-0 px-6 pb-4"
        >
          <StatusCapsuleGroup>
            <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-center gap-2">
              {showExecutionPlanCapsule && (
                <ExecutionPlanCapsule plan={executionPlan} inline />
              )}
              {showComposerGitPill && composerGitSlot}
              {activeSubagentsSlot}
            </div>
          </StatusCapsuleGroup>
        </div>
      )}

      {activity.showQueuedBanner && activeTurn && (
        <QueuedTurnBanner
          turn={activeTurn}
          cancelling={activity.isStopping}
          disabled={exitSettling}
          onCancel={composerProps.onInterrupt}
        />
      )}

      {pendingSwitchDraft && (
        <PendingHandoffPreviewDivider
          sourceLabel={sourceProviderLabel}
          draft={pendingSwitchDraft}
        />
      )}

      {activity.showInteractionDock && expiredNoticeVisible && (
        <div className="shrink-0 px-6 pb-2">
          <div className="mx-auto w-full max-w-6xl">
            <StatusAlert
              tone="neutral"
              density="compact"
              data-testid="interaction-expired-notice"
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
          </div>
        </div>
      )}

      {hasQueuedFollowups && followupQueue && (
        <div className="shrink-0 px-6">
          <QueuedFollowupsStrip
            controls={followupQueue}
            disabled={exitSettling || showingInteraction}
          />
        </div>
      )}

      <div
        data-testid="thread-bottom-dock-slot"
        data-dock-mode={showingInteraction ? "interaction" : "composer"}
        className="grid w-full"
      >
        <AnimatePresence
          mode="sync"
          initial={false}
          onExitComplete={restoreComposerFocus}
        >
          {showingInteraction ? (
            <motion.div
              key="interaction"
              initial={motionInitial}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{
                ...motionExit,
                transition: {
                  duration: prefersReducedMotion
                    ? 0
                    : THREAD_BOTTOM_DOCK_EXIT_SEC,
                  ease: DOCK_EASE,
                },
              }}
              transition={{
                duration: prefersReducedMotion
                  ? 0
                  : THREAD_BOTTOM_DOCK_ENTER_SEC,
                ease: DOCK_EASE,
              }}
              className="col-start-1 row-start-1 w-full min-w-0 origin-bottom self-end will-change-transform"
            >
              <InteractionDock
                threadId={threadId}
                requests={pendingRequests}
                snapshotHydrated={snapshotHydrated}
                onInteractionExpired={() => setExpiredNoticeVisible(true)}
              />
            </motion.div>
          ) : (
            <motion.div
              key="composer"
              initial={motionInitial}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              onAnimationComplete={restoreComposerFocus}
              exit={{
                ...motionExit,
                transition: {
                  duration: prefersReducedMotion
                    ? 0
                    : THREAD_BOTTOM_DOCK_EXIT_SEC,
                  ease: DOCK_EASE,
                },
              }}
              transition={{
                duration: prefersReducedMotion
                  ? 0
                  : THREAD_BOTTOM_DOCK_ENTER_SEC,
                ease: DOCK_EASE,
              }}
              className="col-start-1 row-start-1 w-full min-w-0 origin-bottom self-end will-change-transform"
            >
              <ThreadComposerArea
                {...composerProps}
                showFollowupsInline={false}
                dismissedFailureTurnIds={dismissedFailureTurnIds}
                onDismissFailureTurnId={(turnId) =>
                  setDismissedFailureTurnIds((prev) =>
                    appendDismissedFailureTurnId(prev, turnId),
                  )
                }
                dismissedReminderThreadId={dismissedReminderThreadId}
                onDismissedReminderThreadIdChange={setDismissedReminderThreadId}
              />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
