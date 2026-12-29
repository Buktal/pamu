/**
 * Controlled and uncontrolled compaction-reminder dismissal state and reminder derivation
 * for `ThreadComposerArea`.
 */

import type { Thread } from "@pamu/contracts";
import { useEffect, useMemo, useState } from "react";
import {
  CONTEXT_COMPACTION_REMINDER_THRESHOLD,
  type ComposerCompactionState,
  deriveContextCompactionReminder,
} from "@/features/threads/composer";

// Manages compaction-reminder dismissal state plus derived reminder visibility.
export function useComposerBannerDismissals(params: {
  thread: Thread;
  compactSupported: boolean;
  hasCompletedTurns: boolean;
  activeTurnRunning: boolean;
  compactionState: ComposerCompactionState;
  composerEditable: boolean;
  workspaceMissing: boolean;
  hasPendingRecovery: boolean;
  isConfirmingRecovery: boolean;
  hasPendingProviderSwitch: boolean;
  hasPendingInteraction: boolean;
  exitSettling: boolean;
  isSubmitting: boolean;
  controlledDismissedReminderThreadId?: string | null;
  onDismissedReminderThreadIdChange?: (threadId: string | null) => void;
}) {
  const { thread } = params;
  const [
    internalDismissedReminderThreadId,
    setInternalDismissedReminderThreadId,
  ] = useState<string | null>(null);

  const dismissedReminderThreadId =
    params.controlledDismissedReminderThreadId !== undefined
      ? params.controlledDismissedReminderThreadId
      : internalDismissedReminderThreadId;
  const setDismissedReminderThreadId =
    params.onDismissedReminderThreadIdChange ??
    setInternalDismissedReminderThreadId;

  const contextUsageRatio =
    thread.contextUsage &&
    thread.contextUsage.maxTokens !== null &&
    thread.contextUsage.maxTokens > 0
      ? thread.contextUsage.usedTokens / thread.contextUsage.maxTokens
      : null;

  // Re-arms the ~85% reminder automatically after compaction refreshes context below the threshold.
  useEffect(() => {
    if (
      dismissedReminderThreadId === thread.id &&
      (thread.isContextUsagePending ||
        contextUsageRatio === null ||
        contextUsageRatio < CONTEXT_COMPACTION_REMINDER_THRESHOLD)
    ) {
      setDismissedReminderThreadId(null);
    }
  }, [
    contextUsageRatio,
    dismissedReminderThreadId,
    setDismissedReminderThreadId,
    thread.isContextUsagePending,
    thread.id,
  ]);

  const compactionReminder = useMemo(
    () =>
      deriveContextCompactionReminder({
        usage: thread.contextUsage,
        pending: thread.isContextUsagePending,
        compactSupported: params.compactSupported,
        hasCompletedTurns: params.hasCompletedTurns,
        activeTurnRunning: params.activeTurnRunning,
        compactionState: params.compactionState,
        composerEditable: params.composerEditable,
        workspaceMissing: params.workspaceMissing,
        hasPendingRecovery: params.hasPendingRecovery,
        isConfirmingRecovery: params.isConfirmingRecovery,
        hasPendingProviderSwitch: params.hasPendingProviderSwitch,
        hasPendingInteraction: params.hasPendingInteraction,
        exitSettling: params.exitSettling,
        isSubmitting: params.isSubmitting,
        dismissed: dismissedReminderThreadId === thread.id,
      }),
    [
      dismissedReminderThreadId,
      params.activeTurnRunning,
      params.compactSupported,
      params.compactionState,
      params.composerEditable,
      params.exitSettling,
      params.hasCompletedTurns,
      params.hasPendingInteraction,
      params.hasPendingProviderSwitch,
      params.hasPendingRecovery,
      params.isConfirmingRecovery,
      params.isSubmitting,
      params.workspaceMissing,
      thread.contextUsage,
      thread.isContextUsagePending,
      thread.id,
    ],
  );

  return {
    compactionReminder,
    dismissCompactionReminder: () => setDismissedReminderThreadId(thread.id),
  };
}
