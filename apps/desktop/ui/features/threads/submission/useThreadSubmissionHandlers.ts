/**
 * Focused React hooks encapsulating thread compaction commands and idempotent turn-submission
 * handlers (normal send, queued follow-up send, failed-turn retry, and recovery continuation).
 */

import type {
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
import { cancelThreadCompaction, compactThread } from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import { threadProjectionStore } from "@/agent/projection";
import type { ComposerCompactionState } from "@/features/threads/composer/context/contextUsageModel";
import type { ComposerEditorHandle } from "@/features/threads/composer-editor/ComposerEditor";
import { parseCompactSlashCommand } from "@/features/threads/composer-editor/slashCommandHelpers";
import { extractErrorMessage } from "@/i18n";
import { useDraftStore } from "@/state";
import type { ThreadRecoveryBannerModel } from "./recoveryModel";
import {
  type DirectPromptSendExtras,
  type DirectPromptSendOutcome,
  submitDirectFollowupTurn,
  submitThreadComposerTurn,
} from "./submissionRecovery";
import {
  ensureLatestHistoryTail,
  submitRecoveryContinuation,
  submitRetryTurn,
  type TurnExecutionSettings,
} from "./turnSubmission";
import type { TurnSubmitGuard } from "./turnSubmitGuard";

interface UseThreadCompactionParams {
  threadId: string;
  projectedThreadId: string;
  activeTurn: Turn | null;
  compactionState?: ComposerCompactionState;
  isCompactionStopping?: boolean;
  isArchived: boolean;
  isInstanceDeleted: boolean;
  hasPendingInteraction: boolean;
  workspaceMissing: boolean;
  worktreeMissing: boolean;
  exitSettling: boolean;
  isSubmitting: boolean;
  isConfirmingRecovery: boolean;
  compactSupported: boolean;
  hasAttachmentsPendingOrReady: boolean;
  hasCompletedTurns: boolean;
  composerEditorRef?: RefObject<ComposerEditorHandle | null>;
}

// Evaluates compaction preconditions and returns either a silent skip, an inline error key, or ready.
function evaluateCompactionGate(
  params: UseThreadCompactionParams,
  fromSlash: boolean,
): "ok" | "skip" | "unsupported" | "attachments" | "empty" {
  if (
    params.isArchived ||
    params.isInstanceDeleted ||
    params.hasPendingInteraction ||
    params.workspaceMissing ||
    params.worktreeMissing ||
    params.exitSettling ||
    params.isSubmitting ||
    params.isConfirmingRecovery
  ) {
    return "skip";
  }
  if (!params.compactSupported) return "unsupported";
  if (fromSlash && params.hasAttachmentsPendingOrReady) return "attachments";
  if (!params.hasCompletedTurns && params.activeTurn === null) return "empty";
  return "ok";
}

// Dispatches one single-flight compaction cancel and latches cancelling state until settlement or error.
export async function executeCompactionCancellation(params: {
  threadId: string;
  projectedThreadId: string;
  exitSettling: boolean;
  isCompactionStopping: boolean;
  inFlightRef: { current: boolean };
  cancellingThreadIdRef: { current: string | null };
  setCancellingThreadId: (next: string | null) => void;
  setThreadSendError: (threadId: string, message: string | null) => void;
  cancelCompaction: (threadId: string) => Promise<void>;
  syncActiveThreadSnapshot: () => Promise<unknown>;
  fallbackError: string;
}): Promise<boolean> {
  const {
    threadId,
    projectedThreadId,
    exitSettling,
    isCompactionStopping,
    inFlightRef,
    cancellingThreadIdRef,
    setCancellingThreadId,
    setThreadSendError,
    cancelCompaction,
    syncActiveThreadSnapshot,
    fallbackError,
  } = params;
  if (
    exitSettling ||
    isCompactionStopping ||
    inFlightRef.current ||
    cancellingThreadIdRef.current === threadId
  ) {
    return false;
  }
  inFlightRef.current = true;
  cancellingThreadIdRef.current = threadId;
  setCancellingThreadId(threadId);
  setThreadSendError(threadId, null);
  try {
    await cancelCompaction(projectedThreadId);
    return true;
  } catch (error) {
    if (cancellingThreadIdRef.current === threadId) {
      cancellingThreadIdRef.current = null;
      setCancellingThreadId(null);
    }
    if (hasCommandFailureCode(error, "turn_not_active")) {
      void syncActiveThreadSnapshot();
    } else {
      setThreadSendError(threadId, extractErrorMessage(error) || fallbackError);
    }
    return false;
  } finally {
    inFlightRef.current = false;
  }
}

// Coordinates manual context compaction and cancellation with single-flight protection.
export function useThreadCompactionActions(params: UseThreadCompactionParams) {
  const {
    threadId,
    projectedThreadId,
    compactionState = "idle",
    isCompactionStopping = false,
    exitSettling,
    composerEditorRef,
  } = params;
  const { t } = useTranslation();
  const setThreadDraft = useDraftStore((state) => state.setThreadDraft);
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);
  const [isCompacting, setIsCompacting] = useState(false);
  const [cancellingThreadId, setCancellingThreadId] = useState<string | null>(
    null,
  );
  const compactInFlightRef = useRef(false);
  const cancelCompactionInFlightRef = useRef(false);
  const cancellingThreadIdRef = useRef<string | null>(null);
  const paramsRef = useRef(params);
  paramsRef.current = params;

  useEffect(() => {
    if (
      compactionState === "idle" ||
      (cancellingThreadIdRef.current !== null &&
        cancellingThreadIdRef.current !== threadId)
    ) {
      cancellingThreadIdRef.current = null;
      setCancellingThreadId(null);
    }
  }, [compactionState, threadId]);

  const handleCompact = useCallback(
    async (
      customInstructions?: string | null,
      options?: { fromSlash?: boolean },
    ): Promise<boolean> => {
      const gate = evaluateCompactionGate(
        paramsRef.current,
        Boolean(options?.fromSlash),
      );
      if (gate === "skip" || compactInFlightRef.current) return false;
      if (gate !== "ok") {
        const keyMap = {
          unsupported: "composer.contextCompactUnsupported",
          attachments: "composer.contextCompactAttachmentsBlocked",
          empty: "composer.contextCompactEmptyBlocked",
        } as const;
        setThreadSendError(threadId, t(keyMap[gate]));
        return false;
      }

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
      composerEditorRef,
      projectedThreadId,
      setThreadDraft,
      setThreadSendError,
      t,
      threadId,
    ],
  );

  const handleCancelCompaction = useCallback(async () => {
    await executeCompactionCancellation({
      threadId,
      projectedThreadId,
      exitSettling,
      isCompactionStopping: Boolean(paramsRef.current.isCompactionStopping),
      inFlightRef: cancelCompactionInFlightRef,
      cancellingThreadIdRef,
      setCancellingThreadId,
      setThreadSendError,
      cancelCompaction: cancelThreadCompaction,
      syncActiveThreadSnapshot: () =>
        threadProjectionStore.getState().syncActiveThreadSnapshot(),
      fallbackError: t("errors.interruptTurnFailed"),
    });
  }, [exitSettling, projectedThreadId, setThreadSendError, t, threadId]);

  const isCancellingCompaction =
    isCompactionStopping || cancellingThreadId === threadId;

  return {
    isCompacting,
    isCancellingCompaction,
    handleCompact,
    handleCancelCompaction,
  };
}

// Wires recovery continuation and failed-turn retry callbacks with per-turn retry latching.
export function useThreadRecoveryAndRetryHandlers(params: {
  threadId: string;
  execution: TurnExecutionSettings;
  submitGuard: TurnSubmitGuard;
  latestTurnId: string | null;
  canConfirmRecovery: boolean;
  canRetryLatestFailedTurn: boolean;
  pendingRecovery: ThreadRecoveryBannerModel | null;
  setIsSubmitting: (next: boolean) => void;
  setIsConfirmingRecovery: (next: boolean) => void;
  setRetriedFailedTurnId: (turnId: string | null) => void;
  dismissRecoveryTurn: (turnId: string) => void;
}) {
  const {
    threadId,
    execution,
    submitGuard,
    latestTurnId,
    canConfirmRecovery,
    canRetryLatestFailedTurn,
    pendingRecovery,
    setIsSubmitting,
    setIsConfirmingRecovery,
    setRetriedFailedTurnId,
    dismissRecoveryTurn,
  } = params;
  const { t } = useTranslation();
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);
  const retriedFailedTurnIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (
      retriedFailedTurnIdRef.current !== null &&
      latestTurnId !== retriedFailedTurnIdRef.current
    ) {
      retriedFailedTurnIdRef.current = null;
      setRetriedFailedTurnId(null);
    }
  }, [latestTurnId, setRetriedFailedTurnId]);

  const handleConfirmRecovery = useCallback(async () => {
    await submitRecoveryContinuation({
      canConfirm: canConfirmRecovery,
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
    canConfirmRecovery,
    dismissRecoveryTurn,
    execution,
    pendingRecovery,
    setIsConfirmingRecovery,
    setThreadSendError,
    submitGuard,
    t,
    threadId,
  ]);

  const handleRetryTurn = useCallback(
    async (failedTurnId: string, failedPrompt: string) => {
      await submitRetryTurn({
        canRetry:
          canRetryLatestFailedTurn &&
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
      canRetryLatestFailedTurn,
      dismissRecoveryTurn,
      execution,
      pendingRecovery,
      setIsSubmitting,
      setRetriedFailedTurnId,
      setThreadSendError,
      submitGuard,
      t,
      threadId,
    ],
  );

  return { handleConfirmRecovery, handleRetryTurn };
}

// Builds memoized localized copy callbacks shared by composer and queued-followup submission pipelines.
function useSubmissionCopy() {
  const { t } = useTranslation();
  return useMemo(
    () => ({
      formatToastMessage: (message: string) =>
        t("thread.sendFailedPreservedDraftToast", { message }),
      copyActionLabel: t("thread.copyFailedMessageAction"),
      formatAttachmentsLabel: (names: string) =>
        t("thread.failedMessageAttachmentsSuffix", { names }),
      fallbackError: t("errors.sendTurnFailed"),
    }),
    [t],
  );
}

// Wires interactive composer send and direct queued-followup send handlers with shared localized copy.
export function useThreadSendHandlers(params: {
  threadId: string;
  workspacePath: string | null;
  workspaceId: string | null;
  worktreePath: string | null;
  execution: TurnExecutionSettings;
  submitGuard: TurnSubmitGuard;
  canAcceptTurnSubmission: boolean;
  canSendDirectPrompt: boolean;
  pendingRecoveryTurnId: string | null;
  composerEditorRef?: RefObject<ComposerEditorHandle | null>;
  readReadyAttachments: () => TurnAttachmentMeta[];
  onClearSubmittedAttachments: () => void;
  setIsSubmitting: (next: boolean) => void;
  dismissRecoveryTurn: (turnId: string) => void;
  onCompact: (
    customInstructions?: string | null,
    options?: { fromSlash?: boolean },
  ) => Promise<boolean>;
}) {
  const submissionCopy = useSubmissionCopy();
  const {
    threadId,
    workspacePath,
    workspaceId,
    worktreePath,
    execution,
    submitGuard,
    canAcceptTurnSubmission,
    canSendDirectPrompt,
    pendingRecoveryTurnId,
    composerEditorRef,
    readReadyAttachments,
    onClearSubmittedAttachments,
    setIsSubmitting,
    dismissRecoveryTurn,
    onCompact,
  } = params;

  const handleSend = useCallback(
    async () =>
      submitThreadComposerTurn({
        canSubmit: canAcceptTurnSubmission,
        guard: submitGuard,
        threadId,
        workspacePath,
        workspaceId,
        worktreePath,
        execution,
        getEditorHandle: () => composerEditorRef?.current ?? null,
        readReadyAttachments,
        pendingRecoveryTurnId,
        onSubmittingChange: setIsSubmitting,
        onClearSubmittedAttachments,
        onDismissRecovery: dismissRecoveryTurn,
        onCompact,
        parseCompactCommand: parseCompactSlashCommand,
        ...submissionCopy,
      }),
    [
      canAcceptTurnSubmission,
      composerEditorRef,
      dismissRecoveryTurn,
      execution,
      onClearSubmittedAttachments,
      onCompact,
      pendingRecoveryTurnId,
      readReadyAttachments,
      setIsSubmitting,
      submissionCopy,
      submitGuard,
      threadId,
      workspaceId,
      workspacePath,
      worktreePath,
    ],
  );

  const handleSendDirectPrompt = useCallback(
    async (
      promptText: string,
      references: readonly WorkspaceReference[] = [],
      extras?: DirectPromptSendExtras,
    ): Promise<DirectPromptSendOutcome> =>
      submitDirectFollowupTurn({
        canSubmit: canSendDirectPrompt,
        guard: submitGuard,
        threadId,
        workspacePath,
        workspaceId,
        worktreePath,
        execution,
        promptText,
        references,
        extras,
        getEditorHandle: () => composerEditorRef?.current ?? null,
        pendingRecoveryTurnId,
        onSubmittingChange: setIsSubmitting,
        onDismissRecovery: dismissRecoveryTurn,
        ...submissionCopy,
      }),
    [
      canSendDirectPrompt,
      composerEditorRef,
      dismissRecoveryTurn,
      execution,
      pendingRecoveryTurnId,
      setIsSubmitting,
      submissionCopy,
      submitGuard,
      threadId,
      workspaceId,
      workspacePath,
      worktreePath,
    ],
  );

  return { handleSend, handleSendDirectPrompt };
}
