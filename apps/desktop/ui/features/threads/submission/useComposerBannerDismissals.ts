/**
 * Controlled and uncontrolled banner dismissal state and context compaction reminder derivation
 * for `ThreadComposerArea`.
 */

import type { Thread } from "@pamu/contracts";
import { useEffect, useMemo, useState } from "react";
import {
  type ComposerCompactionState,
  deriveContextCompactionReminder,
} from "@/features/threads/composer";
import { CONTEXT_COMPACTION_REMINDER_THRESHOLD } from "@/features/threads/composer/context/ContextUsageButton";
import { upsertLruRecord } from "@/lib/utils";

/** Maximum dismissed failure turn IDs retained per mounted thread dock before evicting oldest entries. */
export const MAX_DISMISSED_FAILURE_TURNS = 64;

// Appends one dismissed failure turn ID with bounded LRU eviction so long sessions cannot grow unboundedly.
export function appendDismissedFailureTurnId(
  prev: readonly string[],
  turnId: string,
): string[] {
  const record: Record<string, true> = {};
  for (const id of prev) {
    record[id] = true;
  }
  return upsertLruRecord(
    record,
    [...prev],
    turnId,
    true,
    null,
    MAX_DISMISSED_FAILURE_TURNS,
  ).order;
}

// Manages failure-banner and compaction-reminder dismissal state plus derived reminder visibility.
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
  controlledDismissedFailureTurnIds?: readonly string[];
  onDismissFailureTurnId?: (turnId: string) => void;
  controlledDismissedReminderThreadId?: string | null;
  onDismissedReminderThreadIdChange?: (threadId: string | null) => void;
}) {
  const { thread } = params;
  const [internalDismissedFailureTurnIds, setInternalDismissedFailureTurnIds] =
    useState<string[]>([]);
  const [
    internalDismissedReminderThreadId,
    setInternalDismissedReminderThreadId,
  ] = useState<string | null>(null);

  const dismissedFailureTurnIds =
    params.controlledDismissedFailureTurnIds ?? internalDismissedFailureTurnIds;
  const dismissedReminderThreadId =
    params.controlledDismissedReminderThreadId !== undefined
      ? params.controlledDismissedReminderThreadId
      : internalDismissedReminderThreadId;
  const setDismissedReminderThreadId =
    params.onDismissedReminderThreadIdChange ??
    setInternalDismissedReminderThreadId;

  const dismissFailureTurnId = (turnId: string) => {
    if (params.onDismissFailureTurnId) {
      params.onDismissFailureTurnId(turnId);
    } else {
      setInternalDismissedFailureTurnIds((prev) =>
        appendDismissedFailureTurnId(prev, turnId),
      );
    }
  };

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
      (thread.contextUsagePending ||
        contextUsageRatio === null ||
        contextUsageRatio < CONTEXT_COMPACTION_REMINDER_THRESHOLD)
    ) {
      setDismissedReminderThreadId(null);
    }
  }, [
    contextUsageRatio,
    dismissedReminderThreadId,
    setDismissedReminderThreadId,
    thread.contextUsagePending,
    thread.id,
  ]);

  const compactionReminder = useMemo(
    () =>
      deriveContextCompactionReminder({
        usage: thread.contextUsage,
        pending: thread.contextUsagePending,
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
      thread.contextUsagePending,
      thread.id,
    ],
  );

  return {
    dismissedFailureTurnIds,
    dismissFailureTurnId,
    compactionReminder,
    dismissCompactionReminder: () => setDismissedReminderThreadId(thread.id),
  };
}
