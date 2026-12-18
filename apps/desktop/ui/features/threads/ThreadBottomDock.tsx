/**
 * Unified bottom dock orchestrator for ThreadView.
 * Renders the centered 32px status capsule bar (execution plan, Git changes, and future active subagents),
 * keeps `QueuedFollowupsStrip` visible above blocking interactions, and animates a shared bottom slot
 * between bounded scrollable `InteractionDock` cards and `ThreadComposerArea` with automatic focus restore.
 */

import type { ExecutionPlan, InteractionRequest, Turn } from "@pamu/contracts";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  QueuedFollowupsStrip,
  QueuedTurnBanner,
} from "@/features/threads/composer";
import {
  PendingHandoffPreviewDivider,
  type PendingProviderSwitchDraft,
} from "@/features/threads/provider-switch";
import { InteractionDock } from "./interactions/InteractionDock";
import {
  ThreadComposerArea,
  type ThreadComposerAreaProps,
} from "./ThreadComposerArea";
import { ExecutionPlanCapsule } from "./turn/ExecutionPlanCapsule";

/** Shared bottom-dock enter/exit motion durations in seconds. */
export const THREAD_BOTTOM_DOCK_ENTER_SEC = 0.26;
export const THREAD_BOTTOM_DOCK_EXIT_SEC = 0.18;

const DOCK_EASE: readonly [number, number, number, number] = [0.22, 1, 0.36, 1];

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
  const prefersReducedMotion = useReducedMotion();
  const { activity, exitSettling, followupQueue, composerEditorRef } =
    composerProps;
  const showingInteraction = activity.composerMode === "hidden_by_interaction";
  const wasShowingInteractionRef = useRef(showingInteraction);
  const pendingFocusRestoreRef = useRef(false);
  const [dismissedFailureTurnIds, setDismissedFailureTurnIds] = useState<
    string[]
  >([]);
  const [dismissedReminderThreadId, setDismissedReminderThreadId] = useState<
    string | null
  >(null);

  const restoreComposerFocus = useCallback(() => {
    if (!pendingFocusRestoreRef.current) return;
    pendingFocusRestoreRef.current = false;
    requestAnimationFrame(() => {
      composerEditorRef?.current?.focus();
    });
  }, [composerEditorRef]);

  // Arms composer focus restoration whenever a blocking interaction settles back into editable input.
  useEffect(() => {
    const wasShowing = wasShowingInteractionRef.current;
    wasShowingInteractionRef.current = showingInteraction;
    if (!wasShowing || showingInteraction || !activity.composerEditable) {
      return;
    }
    pendingFocusRestoreRef.current = true;
    if (prefersReducedMotion) {
      restoreComposerFocus();
    }
  }, [
    activity.composerEditable,
    prefersReducedMotion,
    restoreComposerFocus,
    showingInteraction,
  ]);

  const showCapsules =
    showExecutionPlanCapsule ||
    showComposerGitPill ||
    Boolean(activeSubagentsSlot);

  const hasQueuedFollowups = Boolean(
    followupQueue && followupQueue.items.length > 0,
  );

  const motionInitial = prefersReducedMotion
    ? { opacity: 1, y: 0, scale: 1 }
    : { opacity: 0, y: 8, scale: 0.985 };
  const motionExit = prefersReducedMotion
    ? { opacity: 1, y: 0, scale: 1 }
    : { opacity: 0, y: 6, scale: 0.985 };

  return (
    <div data-testid="thread-bottom-dock" className="shrink-0">
      {showCapsules && (
        <div
          data-testid="execution-plan-dock"
          className="@container/plan-dock shrink-0 px-6 pb-2"
        >
          <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-center gap-2">
            {showExecutionPlanCapsule && (
              <ExecutionPlanCapsule plan={executionPlan} inline />
            )}
            {showComposerGitPill && composerGitSlot}
            {activeSubagentsSlot}
          </div>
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
      >
        <AnimatePresence
          mode="wait"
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
              className="max-h-[45dvh] overflow-y-auto"
            >
              <InteractionDock
                threadId={threadId}
                requests={pendingRequests}
                snapshotHydrated={snapshotHydrated}
              />
            </motion.div>
          ) : (
            <motion.div
              key="composer"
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
            >
              <ThreadComposerArea
                {...composerProps}
                showFollowupsInline={false}
                dismissedFailureTurnIds={dismissedFailureTurnIds}
                onDismissFailureTurnId={(turnId) =>
                  setDismissedFailureTurnIds((prev) =>
                    prev.includes(turnId) ? prev : [...prev, turnId],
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
