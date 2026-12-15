/**
 * Thin React adapter over `threadActivityModel.ts` and `turnSubmission.ts`:
 * owns per-thread action busy flags, derives single-source `activity` gates, and wires
 * turn submission, failed-turn retry, recovery continuation, interruption, execution settings,
 * permission mode updates, archive restoration, and pure Escape-to-stop gating.
 */

import type {
  PermissionMode,
  Thread,
  Turn,
  TurnAttachmentMeta,
  WorkspaceReference,
} from "@pamu/contracts";
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  cancelSubagent,
  cancelThreadCompaction,
  compactThread,
  interruptTurn,
  setThreadExecutionSettings,
  setThreadPermissionMode,
} from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import { threadProjectionStore } from "@/agent/projection";
import {
  type ComposerEditorHandle,
  parseCompactSlashCommand,
} from "@/features/threads/composer";
import { extractErrorMessage } from "@/i18n";
import { useDraftStore } from "@/state";
import type { ThreadRecoveryBannerModel } from "./submission/recoveryModel";
import {
  deriveThreadActivity,
  type ThreadActivityState,
} from "./submission/threadActivityModel";
import {
  ensureLatestHistoryTail,
  readComposerSubmissionSnapshot,
  submitComposerTurn,
  submitRecoveryContinuation,
  submitRetryTurn,
} from "./submission/turnSubmission";
import { threadSubmitRegistry } from "./submission/turnSubmitGuard";
import type { SubagentRowControls } from "./turn/SubagentSummaryRow";

export interface EscapeStopContext {
  defaultPrevented: boolean;
  isComposing: boolean;
  blockingModalOpen: boolean;
  searchOpen: boolean;
  hasPendingInteraction: boolean;
  hasInterruptibleTurn: boolean;
  composedPath?: readonly EventTarget[];
}

// Detects whether a runtime error indicates the target turn already reached a terminal state.
export function isTurnNotActiveError(error: unknown): boolean {
  return hasCommandFailureCode(error, "turn_not_active");
}

// Checks whether a keyboard event path originates inside a non-modal popover or the docked interaction card.
function isInsideProtectedOverlay(
  composedPath: readonly EventTarget[] | undefined,
): boolean {
  if (!composedPath) return false;
  return composedPath.some((target) => {
    if (!target || typeof target !== "object") return false;
    const candidate = target as {
      dataset?: { slot?: string; interactionDock?: string };
    };
    return (
      candidate.dataset?.slot === "popover-content" ||
      candidate.dataset?.interactionDock === "true"
    );
  });
}

// Pure Escape-to-stop gate ensuring dialogs, search, IME, and interaction cards never misfire stop.
export function shouldEscapeTriggerStop(context: EscapeStopContext): boolean {
  if (
    context.defaultPrevented ||
    context.isComposing ||
    context.blockingModalOpen ||
    context.searchOpen ||
    context.hasPendingInteraction ||
    !context.hasInterruptibleTurn
  ) {
    return false;
  }
  return !isInsideProtectedOverlay(context.composedPath);
}

interface UseThreadActionsParams {
  threadId: string;
  projectedThreadId: string;
  workspacePath: string | null;
  workspaceId?: string | null;
  worktreePath?: string | null;
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  activeTurn: Turn | null;
  latestTurnId: string | null;
  isArchived: boolean;
  isInstanceDeleted: boolean;
  hasPendingInteraction: boolean;
  workspaceMissing: boolean;
  worktreeMissing?: boolean;
  exitSettling: boolean;
  hasSubmitContent: boolean;
  attachmentsCanSubmit: boolean;
  hasAttachmentsPendingOrReady?: boolean;
  compactSupported?: boolean;
  subagentCancelSupported?: boolean;
  hasCompletedTurns?: boolean;
  readReadyAttachments: () => TurnAttachmentMeta[];
  onClearSubmittedAttachments: () => void;
  pendingRecovery: ThreadRecoveryBannerModel | null;
  composerEditorRef?: RefObject<ComposerEditorHandle | null>;
  dismissRecoveryTurn: (turnId: string) => void;
  onRestoreThread?: (threadId: string) => Promise<Thread | null>;
}

const EMPTY_CANCELLING_IDS: ReadonlySet<string> = new Set();

// Dispatches one single-flight subagent cancel command with per-thread dedup and benign-race handling.
export async function executeSubagentCancellation(params: {
  threadId: string;
  nativeSubagentId: string;
  canCancel: boolean;
  exitSettling: boolean;
  inFlightByThread: Map<string, Set<string>>;
  onSyncCancelling: (targetThreadId: string) => void;
  onError: (targetThreadId: string, message: string) => void;
  fallbackError: string;
}): Promise<boolean> {
  const {
    threadId,
    nativeSubagentId,
    canCancel,
    exitSettling,
    inFlightByThread,
    onSyncCancelling,
    onError,
    fallbackError,
  } = params;
  if (exitSettling || !canCancel) return false;
  const activeSet = inFlightByThread.get(threadId) ?? new Set<string>();
  if (activeSet.has(nativeSubagentId)) return false;
  activeSet.add(nativeSubagentId);
  inFlightByThread.set(threadId, activeSet);
  onSyncCancelling(threadId);
  try {
    await cancelSubagent({ threadId, nativeSubagentId });
    return true;
  } catch (error) {
    if (!hasCommandFailureCode(error, "subagent_not_active")) {
      onError(threadId, extractErrorMessage(error) || fallbackError);
    }
    return false;
  } finally {
    const targetSet = inFlightByThread.get(threadId);
    targetSet?.delete(nativeSubagentId);
    if (targetSet && targetSet.size === 0) {
      inFlightByThread.delete(threadId);
    }
    onSyncCancelling(threadId);
  }
}

// Coordinates per-subagent inline cancellation state with single-flight dedup per thread.
function useSubagentCancellation({
  threadId,
  canCancel,
  exitSettling,
  setThreadSendError,
}: {
  threadId: string;
  canCancel: boolean;
  exitSettling: boolean;
  setThreadSendError: (threadId: string, message: string | null) => void;
}): SubagentRowControls {
  const { t } = useTranslation();
  const inFlightByThreadRef = useRef<Map<string, Set<string>>>(new Map());
  const [cancellingState, setCancellingState] = useState<{
    threadId: string;
    ids: ReadonlySet<string>;
  }>(() => ({ threadId, ids: EMPTY_CANCELLING_IDS }));

  const cancellingIds = useMemo(() => {
    if (cancellingState.threadId !== threadId) {
      return EMPTY_CANCELLING_IDS;
    }
    return cancellingState.ids;
  }, [cancellingState, threadId]);

  const onCancel = useCallback(
    (nativeSubagentId: string) => {
      void executeSubagentCancellation({
        threadId,
        nativeSubagentId,
        canCancel,
        exitSettling,
        inFlightByThread: inFlightByThreadRef.current,
        onSyncCancelling: (targetThreadId) => {
          const ids = inFlightByThreadRef.current.get(targetThreadId);
          setCancellingState({
            threadId: targetThreadId,
            ids: ids && ids.size > 0 ? new Set(ids) : EMPTY_CANCELLING_IDS,
          });
        },
        onError: setThreadSendError,
        fallbackError: t("errors.cancelSubagentFailed"),
      });
    },
    [canCancel, exitSettling, setThreadSendError, t, threadId],
  );

  return useMemo(
    () => ({ canCancel, cancellingIds, onCancel }),
    [canCancel, cancellingIds, onCancel],
  );
}

// Coordinates single-source thread activity derivation and turn/thread action handlers.
export function useThreadActions({
  threadId,
  projectedThreadId,
  workspacePath,
  workspaceId = null,
  worktreePath = null,
  instanceId,
  permissionMode,
  modelId,
  reasoningEffort,
  activeTurn,
  latestTurnId,
  isArchived,
  isInstanceDeleted,
  hasPendingInteraction,
  workspaceMissing,
  worktreeMissing = false,
  exitSettling,
  hasSubmitContent,
  attachmentsCanSubmit,
  hasAttachmentsPendingOrReady = false,
  compactSupported = false,
  subagentCancelSupported = false,
  hasCompletedTurns = false,
  readReadyAttachments,
  onClearSubmittedAttachments,
  pendingRecovery,
  composerEditorRef,
  dismissRecoveryTurn,
  onRestoreThread,
}: UseThreadActionsParams) {
  const { t } = useTranslation();
  const setThreadDraft = useDraftStore((state) => state.setThreadDraft);
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isConfirmingRecovery, setIsConfirmingRecovery] = useState(false);
  const [isInterrupting, setIsInterrupting] = useState(false);
  const [isRestoringArchive, setIsRestoringArchive] = useState(false);
  const [isUpdatingPermissionMode, setIsUpdatingPermissionMode] =
    useState(false);
  const [isUpdatingExecutionSettings, setIsUpdatingExecutionSettings] =
    useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  const [isCancellingCompaction, setIsCancellingCompaction] = useState(false);
  const [retriedFailedTurnId, setRetriedFailedTurnId] = useState<string | null>(
    null,
  );
  const retriedFailedTurnIdRef = useRef<string | null>(null);
  const interruptInFlightRef = useRef<string | null>(null);
  const compactInFlightRef = useRef(false);
  const cancelCompactionInFlightRef = useRef(false);

  const subagentControls = useSubagentCancellation({
    threadId,
    canCancel: subagentCancelSupported && !isArchived && !isInstanceDeleted,
    exitSettling,
    setThreadSendError,
  });

  const submitGuard = threadSubmitRegistry.get(threadId);
  const execution = useMemo(
    () => ({ instanceId, permissionMode, modelId, reasoningEffort }),
    [instanceId, modelId, permissionMode, reasoningEffort],
  );

  const activity: ThreadActivityState = useMemo(
    () =>
      deriveThreadActivity({
        isArchived,
        isInstanceDeleted,
        activeTurn,
        hasPendingInteraction,
        hasPendingRecovery: pendingRecovery !== null,
        workspaceMissing,
        worktreeMissing,
        exitSettling,
        isSubmitting,
        isConfirmingRecovery,
        isInterrupting,
        latestTurnId,
        retriedFailedTurnId,
        hasSubmitContent,
        attachmentsCanSubmit,
      }),
    [
      activeTurn,
      attachmentsCanSubmit,
      exitSettling,
      hasPendingInteraction,
      hasSubmitContent,
      isArchived,
      isConfirmingRecovery,
      isInstanceDeleted,
      isInterrupting,
      isSubmitting,
      latestTurnId,
      pendingRecovery,
      retriedFailedTurnId,
      workspaceMissing,
      worktreeMissing,
    ],
  );

  // Clears the retry latch once the thread advances past that failed turn or switches threads.
  useEffect(() => {
    if (
      retriedFailedTurnIdRef.current !== null &&
      latestTurnId !== retriedFailedTurnIdRef.current
    ) {
      retriedFailedTurnIdRef.current = null;
      setRetriedFailedTurnId(null);
    }
  }, [latestTurnId]);

  // Interrupts the active turn once per turnId, settling cleanly if the turn already finished.
  const handleInterrupt = useCallback(async () => {
    if (!activeTurn || !activity.canInterrupt) return;
    if (interruptInFlightRef.current === activeTurn.id) return;

    interruptInFlightRef.current = activeTurn.id;
    setIsInterrupting(true);
    setThreadSendError(threadId, null);
    try {
      await interruptTurn({ threadId, turnId: activeTurn.id });
    } catch (error) {
      if (isTurnNotActiveError(error)) {
        void threadProjectionStore.getState().syncActiveThreadSnapshot();
      } else {
        setThreadSendError(
          threadId,
          extractErrorMessage(error) || t("errors.interruptTurnFailed"),
        );
      }
    } finally {
      if (interruptInFlightRef.current === activeTurn.id) {
        interruptInFlightRef.current = null;
      }
      setIsInterrupting(false);
    }
  }, [activeTurn, activity.canInterrupt, setThreadSendError, t, threadId]);

  // Restores an archived thread in place so the user can resume sending turns immediately.
  const handleRestoreArchived = useCallback(async () => {
    if (!onRestoreThread || isRestoringArchive) return;
    setIsRestoringArchive(true);
    try {
      await onRestoreThread(projectedThreadId);
    } finally {
      setIsRestoringArchive(false);
    }
  }, [isRestoringArchive, onRestoreThread, projectedThreadId]);

  // Updates only this thread's persisted permission mode without touching other threads or provider defaults.
  const handleChangePermissionMode = useCallback(
    async (nextMode: PermissionMode) => {
      if (isArchived || exitSettling || isUpdatingPermissionMode) return;
      if (nextMode === permissionMode) return;
      setIsUpdatingPermissionMode(true);
      setThreadSendError(threadId, null);
      try {
        await setThreadPermissionMode({
          threadId: projectedThreadId,
          permissionMode: nextMode,
        });
      } catch (error) {
        setThreadSendError(
          threadId,
          extractErrorMessage(error) || t("permission.updateFailed"),
        );
      } finally {
        setIsUpdatingPermissionMode(false);
      }
    },
    [
      exitSettling,
      isArchived,
      isUpdatingPermissionMode,
      permissionMode,
      projectedThreadId,
      setThreadSendError,
      t,
      threadId,
    ],
  );

  // Updates only this thread's model & reasoning effort (apply_on_next_turn, permitted even mid-turn).
  const handleChangeExecutionSettings = useCallback(
    async (next: {
      modelId: string | null;
      reasoningEffort: string | null;
    }) => {
      if (isArchived || exitSettling || isUpdatingExecutionSettings) return;
      if (
        next.modelId === modelId &&
        next.reasoningEffort === reasoningEffort
      ) {
        return;
      }
      setIsUpdatingExecutionSettings(true);
      setThreadSendError(threadId, null);
      try {
        await setThreadExecutionSettings({
          threadId: projectedThreadId,
          modelId: next.modelId,
          reasoningEffort: next.reasoningEffort,
        });
      } catch (error) {
        setThreadSendError(
          threadId,
          extractErrorMessage(error) || t("composer.modelPickerUpdateFailed"),
        );
      } finally {
        setIsUpdatingExecutionSettings(false);
      }
    },
    [
      exitSettling,
      isArchived,
      isUpdatingExecutionSettings,
      modelId,
      projectedThreadId,
      reasoningEffort,
      setThreadSendError,
      t,
      threadId,
    ],
  );

  // Explicitly resumes an interrupted thread only after the user confirms via the recovery card.
  const handleConfirmRecovery = useCallback(async () => {
    await submitRecoveryContinuation({
      canConfirm: activity.canConfirmRecovery,
      guard: submitGuard,
      threadId,
      pendingRecovery,
      execution,
      onConfirmingChange: setIsConfirmingRecovery,
      onBeforeSend: () => setThreadSendError(threadId, null),
      onDismissRecovery: dismissRecoveryTurn,
      onFailure: (message) => setThreadSendError(threadId, message),
      fallbackError: t("errors.sendTurnFailed"),
    });
  }, [
    activity.canConfirmRecovery,
    dismissRecoveryTurn,
    execution,
    pendingRecovery,
    setThreadSendError,
    submitGuard,
    t,
    threadId,
  ]);

  // Retries the latest failed turn via the headless retry pipeline under the same idempotent guard.
  const handleRetryTurn = useCallback(
    async (failedTurnId: string, failedPrompt: string) => {
      await submitRetryTurn({
        canRetry:
          activity.canRetryLatestFailedTurn &&
          retriedFailedTurnIdRef.current !== failedTurnId,
        guard: submitGuard,
        threadId,
        failedTurnId,
        failedPrompt,
        execution,
        pendingRecoveryTurnId: pendingRecovery?.turnId ?? null,
        onSubmittingChange: setIsSubmitting,
        onBeforeSend: () => setThreadSendError(threadId, null),
        onLatchRetriedTurn: (latchedId) => {
          retriedFailedTurnIdRef.current = latchedId;
          setRetriedFailedTurnId(latchedId);
        },
        onDismissRecovery: dismissRecoveryTurn,
        onFailure: (message) => setThreadSendError(threadId, message),
        fallbackError: t("errors.sendTurnFailed"),
      });
    },
    [
      activity.canRetryLatestFailedTurn,
      dismissRecoveryTurn,
      execution,
      pendingRecovery,
      setThreadSendError,
      submitGuard,
      t,
      threadId,
    ],
  );

  // Triggers or queues manual context compaction with empty-thread, capability, and slash-attachment gating.
  const handleCompact = useCallback(
    async (
      customInstructions?: string | null,
      options?: { fromSlash?: boolean },
    ): Promise<boolean> => {
      if (
        isArchived ||
        isInstanceDeleted ||
        hasPendingInteraction ||
        workspaceMissing ||
        worktreeMissing ||
        exitSettling ||
        isSubmitting ||
        isConfirmingRecovery
      ) {
        return false;
      }
      if (!compactSupported) {
        setThreadSendError(threadId, t("composer.contextCompactUnsupported"));
        return false;
      }
      if (options?.fromSlash && hasAttachmentsPendingOrReady) {
        setThreadSendError(
          threadId,
          t("composer.contextCompactAttachmentsBlocked"),
        );
        return false;
      }
      if (!hasCompletedTurns && activeTurn === null) {
        setThreadSendError(threadId, t("composer.contextCompactEmptyBlocked"));
        return false;
      }
      if (compactInFlightRef.current) return false;

      compactInFlightRef.current = true;
      setIsCompacting(true);
      setThreadSendError(threadId, null);
      try {
        await ensureLatestHistoryTail(projectedThreadId);
        await compactThread({
          threadId: projectedThreadId,
          customInstructions: customInstructions ?? null,
          trigger: "manual",
        });
        if (options?.fromSlash) {
          setThreadDraft(threadId, "", null);
          composerEditorRef?.current?.clear();
        }
        return true;
      } catch (error) {
        setThreadSendError(
          threadId,
          extractErrorMessage(error) || t("errors.codes.compaction_failed"),
        );
        return false;
      } finally {
        compactInFlightRef.current = false;
        setIsCompacting(false);
      }
    },
    [
      activeTurn,
      compactSupported,
      composerEditorRef,
      exitSettling,
      hasAttachmentsPendingOrReady,
      hasCompletedTurns,
      hasPendingInteraction,
      isArchived,
      isConfirmingRecovery,
      isInstanceDeleted,
      isSubmitting,
      projectedThreadId,
      setThreadDraft,
      setThreadSendError,
      t,
      threadId,
      workspaceMissing,
      worktreeMissing,
    ],
  );

  // Cancels an active or queued context compaction on the thread, settling cleanly if already terminal.
  const handleCancelCompaction = useCallback(async () => {
    if (exitSettling || cancelCompactionInFlightRef.current) return;
    cancelCompactionInFlightRef.current = true;
    setIsCancellingCompaction(true);
    setThreadSendError(threadId, null);
    try {
      await cancelThreadCompaction(projectedThreadId);
    } catch (error) {
      if (isTurnNotActiveError(error)) {
        void threadProjectionStore.getState().syncActiveThreadSnapshot();
      } else {
        setThreadSendError(
          threadId,
          extractErrorMessage(error) || t("errors.interruptTurnFailed"),
        );
      }
    } finally {
      cancelCompactionInFlightRef.current = false;
      setIsCancellingCompaction(false);
    }
  }, [exitSettling, projectedThreadId, setThreadSendError, t, threadId]);

  // Validates structured `@` workspace references, intercepts `/compact`, and dispatches normal turns via the shared pipeline.
  const handleSend = useCallback(async () => {
    const readSnapshot = () => {
      const drafts = useDraftStore.getState();
      return readComposerSubmissionSnapshot({
        editorHandle: composerEditorRef?.current,
        fallbackText: drafts.threadDrafts[threadId] ?? "",
        fallbackRichDraft: drafts.threadRichDrafts[threadId] ?? null,
      });
    };
    const parsedCompact = parseCompactSlashCommand(readSnapshot().prompt);
    if (parsedCompact !== null) {
      await handleCompact(parsedCompact.customInstructions, {
        fromSlash: true,
      });
      return;
    }

    await submitComposerTurn({
      canSubmit: activity.canAcceptTurnSubmission,
      guard: submitGuard,
      workspacePath,
      workspaceId,
      worktreePath,
      execution,
      readSnapshot,
      readReadyAttachments,
      applyReferenceValidations: (validations) =>
        composerEditorRef?.current?.applyReferenceValidations(validations) ?? 0,
      resolveTargetThreadId: async () => threadId,
      onSubmittingChange: setIsSubmitting,
      onBeforeSend: () => setThreadSendError(threadId, null),
      onSuccess: (_sentThreadId, hasAttachments) => {
        setThreadDraft(threadId, "", null);
        composerEditorRef?.current?.clear();
        if (hasAttachments) {
          onClearSubmittedAttachments();
        }
        if (pendingRecovery) {
          dismissRecoveryTurn(pendingRecovery.turnId);
        }
      },
      onInvalidReferences: (invalidCount) => {
        setThreadSendError(
          threadId,
          t("composer.invalidReferencesBlocked", { count: invalidCount }),
        );
      },
      onFailure: (message) => setThreadSendError(threadId, message),
      fallbackError: t("errors.sendTurnFailed"),
    });
  }, [
    activity.canAcceptTurnSubmission,
    composerEditorRef,
    dismissRecoveryTurn,
    execution,
    handleCompact,
    onClearSubmittedAttachments,
    pendingRecovery,
    readReadyAttachments,
    setThreadDraft,
    setThreadSendError,
    submitGuard,
    t,
    threadId,
    workspaceId,
    workspacePath,
    worktreePath,
  ]);

  // Sends one queued follow-up prompt and optional references directly through the shared idempotent submit pipeline.
  const handleSendDirectPrompt = useCallback(
    async (
      promptText: string,
      references: readonly WorkspaceReference[] = [],
    ): Promise<boolean> => {
      const trimmed = promptText.trim();
      if (!trimmed) return false;
      const result = await submitComposerTurn({
        canSubmit:
          !isArchived &&
          !isInstanceDeleted &&
          !workspaceMissing &&
          !worktreeMissing &&
          !exitSettling &&
          !hasPendingInteraction &&
          activeTurn === null &&
          !isSubmitting,
        guard: submitGuard,
        workspacePath,
        workspaceId,
        worktreePath,
        execution,
        readSnapshot: () => ({
          prompt: trimmed,
          richDraft: null,
          references: [...references],
        }),
        readReadyAttachments: () => [],
        applyReferenceValidations: () => 0,
        resolveTargetThreadId: async () => threadId,
        onSubmittingChange: setIsSubmitting,
        onBeforeSend: () => setThreadSendError(threadId, null),
        onSuccess: () => {
          if (pendingRecovery) {
            dismissRecoveryTurn(pendingRecovery.turnId);
          }
        },
        onInvalidReferences: (invalidCount) => {
          setThreadSendError(
            threadId,
            t("composer.invalidReferencesBlocked", { count: invalidCount }),
          );
        },
        onFailure: (message) => setThreadSendError(threadId, message),
        fallbackError: t("errors.sendTurnFailed"),
      });
      return result.status === "sent";
    },
    [
      activeTurn,
      dismissRecoveryTurn,
      execution,
      exitSettling,
      hasPendingInteraction,
      isArchived,
      isInstanceDeleted,
      isSubmitting,
      pendingRecovery,
      setThreadSendError,
      submitGuard,
      t,
      threadId,
      workspaceId,
      workspacePath,
      worktreeMissing,
      worktreePath,
      workspaceMissing,
    ],
  );

  return {
    activity,
    submitGuard,
    isSubmitting,
    isConfirmingRecovery,
    isInterrupting,
    isRestoringArchive,
    isUpdatingPermissionMode,
    isUpdatingExecutionSettings,
    isCompacting,
    isCancellingCompaction,
    retriedFailedTurnId,
    subagentControls,
    handleInterrupt,
    handleRestoreArchived,
    handleChangePermissionMode,
    handleChangeExecutionSettings,
    handleConfirmRecovery,
    handleRetryTurn,
    handleCompact,
    handleCancelCompaction,
    handleSend,
    handleSendDirectPrompt,
  };
}
