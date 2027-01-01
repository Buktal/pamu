/**
 * Focused React hooks encapsulating thread compaction commands and idempotent turn-submission
 * handlers (normal send, queued follow-up send, failed-turn retry, and recovery continuation).
 */

import type {
  Turn,
  TurnAttachmentMeta,
  WorkspaceReference,
} from "@pamu/contracts";
import type { LRUCache } from "lru-cache";
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { cancelThreadCompaction, compactThread } from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import { threadProjectionStore } from "@/agent/projection";
import type { ComposerCompactionState } from "@/features/threads/composer/context/contextUsageModel";
import type { ComposerEditorHandle } from "@/features/threads/composer-editor/ComposerEditor";
import { parseCompactSlashCommand } from "@/features/threads/composer-editor/slashCommandHelpers";
import { extractErrorMessage, type SimpleTranslateFn } from "@/i18n";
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
  submitRegenerateTurn,
  submitRetryTurn,
  type TurnExecutionSettings,
} from "./turnSubmission";
import type { TurnSubmitGuard } from "./turnSubmitGuard";
import {
  type CompactionCancelLatchEntry,
  clearThreadCompactionLatch,
  deriveSnapshotCompactionStatus,
  ensureLatchProjectionSubscription,
  getCompactionLatchVersion,
  MODULE_COMPACTION_CANCEL_LATCHES,
  matchesCompactionLatch,
  maybeReleaseLatchProjectionSubscription,
  notifyCompactionLatches,
  reconcileCompactionLatchEntry,
  resolveCompactionKey,
  subscribeCompactionLatches,
  useCompactionLatchSync,
} from "./useThreadProjectionState";

export { type CompactionCancelLatchEntry, clearThreadCompactionLatch };

interface UseThreadCompactionParams {
  threadId: string;
  projectedThreadId: string;
  activeTurn: Turn | null;
  activeCompactionTurn?: Turn | null;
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

// Dispatches one per-thread single-flight compaction cancel and latches cancelling state per compaction cycle.
export async function executeCompactionCancellation(params: {
  threadId: string;
  projectedThreadId: string;
  compactionKey?: string | null;
  exitSettling: boolean;
  isCompactionStopping: boolean;
  latchesRef: { current: LRUCache<string, CompactionCancelLatchEntry> };
  getLatestCompaction?: () =>
    | {
        compactionState: ComposerCompactionState;
        compactionKey: string | null;
      }
    | null
    | undefined;
  onCancellingChange: (next: string | null) => void;
  setThreadSendError: (threadId: string, message: string | null) => void;
  cancelCompaction: (threadId: string) => Promise<void>;
  syncThreadSnapshot: (threadId: string) => Promise<unknown>;
  fallbackError: string;
}): Promise<boolean> {
  const {
    threadId,
    projectedThreadId,
    compactionKey = null,
    exitSettling,
    isCompactionStopping,
    latchesRef,
    getLatestCompaction,
    onCancellingChange,
    setThreadSendError,
    cancelCompaction,
    syncThreadSnapshot,
    fallbackError,
  } = params;
  const existing = latchesRef.current.get(threadId);
  if (
    compactionKey === null ||
    exitSettling ||
    isCompactionStopping ||
    existing?.inFlight ||
    matchesCompactionLatch(existing, "running", compactionKey)
  ) {
    return false;
  }
  const startingPhase = compactionKey === "starting";
  const entry: CompactionCancelLatchEntry = {
    inFlight: true,
    compactionKey: startingPhase ? null : compactionKey,
    startingPhase,
  };
  latchesRef.current.set(threadId, entry);
  if (latchesRef.current === MODULE_COMPACTION_CANCEL_LATCHES) {
    ensureLatchProjectionSubscription();
  }
  onCancellingChange(threadId);
  setThreadSendError(threadId, null);
  try {
    await cancelCompaction(projectedThreadId);
    return true;
  } catch (error) {
    if (latchesRef.current.get(threadId) === entry) {
      latchesRef.current.delete(threadId);
      maybeReleaseLatchProjectionSubscription();
      onCancellingChange(null);
    }
    if (hasCommandFailureCode(error, "turn_not_active")) {
      void syncThreadSnapshot(threadId);
    } else {
      setThreadSendError(threadId, extractErrorMessage(error) || fallbackError);
    }
    return false;
  } finally {
    if (latchesRef.current.get(threadId) === entry) {
      latchesRef.current.set(threadId, { ...entry, inFlight: false });
      const latest = getLatestCompaction?.();
      const clearedOrChanged =
        latest === null
          ? latchesRef.current.delete(threadId)
          : latest
            ? reconcileCompactionLatchEntry(
                latchesRef.current,
                threadId,
                latest.compactionState,
                latest.compactionKey,
              )
            : false;
      if (clearedOrChanged) {
        maybeReleaseLatchProjectionSubscription();
        onCancellingChange(null);
      }
    }
  }
}

// Runs one manual compaction request with precondition gating, single-flight locking, and error surfacing.
async function executeCompactionRequest(params: {
  threadId: string;
  projectedThreadId: string;
  customInstructions?: string | null;
  fromSlash: boolean;
  latestParams: UseThreadCompactionParams;
  compactInFlightRef: { current: boolean };
  composerEditorRef?: RefObject<ComposerEditorHandle | null>;
  activeThreadIdRef: RefObject<string>;
  setIsCompacting: (next: boolean) => void;
  setThreadDraft: (threadId: string, draft: string, richDraft: null) => void;
  setThreadSendError: (threadId: string, message: string | null) => void;
  t: SimpleTranslateFn;
}): Promise<boolean> {
  const {
    threadId,
    projectedThreadId,
    customInstructions,
    fromSlash,
    latestParams,
    compactInFlightRef,
    composerEditorRef,
    activeThreadIdRef,
    setIsCompacting,
    setThreadDraft,
    setThreadSendError,
    t,
  } = params;
  const gate = evaluateCompactionGate(latestParams, fromSlash);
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

  const submittedDraft = fromSlash
    ? (composerEditorRef?.current?.getSnapshot().text ??
      useDraftStore.getState().threadDrafts[threadId] ??
      "")
    : null;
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
    const liveDraft =
      composerEditorRef?.current?.getSnapshot().text ??
      useDraftStore.getState().threadDrafts[threadId] ??
      "";
    if (
      fromSlash &&
      activeThreadIdRef.current === threadId &&
      liveDraft === submittedDraft
    ) {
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
}

// Reads the live compaction phase from `threadProjectionStore`:
// `null` means evicted (safe to delete latch), `undefined` means hydrating (preserve latch).
function readLatestCompaction(threadId: string) {
  const projections = threadProjectionStore.getState().projections;
  if (!(threadId in projections)) return null;
  const snapshot = projections[threadId]?.snapshot;
  if (!snapshot) return undefined;
  const { activeTurn, activeCompactionTurn, compactionState } =
    deriveSnapshotCompactionStatus(snapshot);
  return {
    compactionState,
    compactionKey: resolveCompactionKey(
      activeTurn,
      activeCompactionTurn,
      compactionState,
    ),
  };
}

// Coordinates manual context compaction and cancellation with per-thread single-flight protection.
export function useThreadCompactionActions(params: UseThreadCompactionParams) {
  const {
    threadId,
    projectedThreadId,
    activeTurn,
    activeCompactionTurn = null,
    compactionState = "idle",
    isCompactionStopping = false,
    exitSettling,
    composerEditorRef,
  } = params;
  const { t } = useTranslation();
  const setThreadDraft = useDraftStore((state) => state.setThreadDraft);
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);
  const [isCompacting, setIsCompacting] = useState(false);
  useSyncExternalStore(
    subscribeCompactionLatches,
    getCompactionLatchVersion,
    getCompactionLatchVersion,
  );
  const compactInFlightRef = useRef(false);
  const cancelLatchesRef = useRef(MODULE_COMPACTION_CANCEL_LATCHES);
  const activeThreadIdRef = useRef(threadId);
  activeThreadIdRef.current = threadId;
  const mountedRef = useRef(true);
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const compactionKey = resolveCompactionKey(
    activeTurn,
    activeCompactionTurn,
    compactionState,
  );
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useCompactionLatchSync(
    threadId,
    compactionState,
    compactionKey,
    cancelLatchesRef,
  );

  const handleCompact = useCallback(
    (
      customInstructions?: string | null,
      options?: { fromSlash?: boolean },
    ): Promise<boolean> =>
      executeCompactionRequest({
        threadId,
        projectedThreadId,
        customInstructions,
        fromSlash: Boolean(options?.fromSlash),
        latestParams: paramsRef.current,
        compactInFlightRef,
        composerEditorRef,
        activeThreadIdRef,
        setIsCompacting,
        setThreadDraft,
        setThreadSendError,
        t,
      }),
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
    if (!mountedRef.current) return;
    const latest = readLatestCompaction(threadId);
    if (!latest) return;
    await executeCompactionCancellation({
      threadId,
      projectedThreadId,
      compactionKey: latest.compactionKey,
      exitSettling,
      isCompactionStopping: Boolean(paramsRef.current.isCompactionStopping),
      latchesRef: cancelLatchesRef,
      getLatestCompaction: () => readLatestCompaction(threadId),
      onCancellingChange: () => notifyCompactionLatches(),
      setThreadSendError,
      cancelCompaction: cancelThreadCompaction,
      syncThreadSnapshot: (targetThreadId) =>
        threadProjectionStore.getState().syncThreadSnapshot(targetThreadId),
      fallbackError: t("errors.interruptTurnFailed"),
    });
  }, [exitSettling, projectedThreadId, setThreadSendError, t, threadId]);

  const activeLatch = cancelLatchesRef.current.get(threadId);
  const latchMatchesActive = matchesCompactionLatch(
    activeLatch,
    compactionState,
    compactionKey,
  );

  return {
    isCompacting,
    isCancellingCompaction: isCompactionStopping || latchMatchesActive,
    handleCompact,
    handleCancelCompaction,
  };
}

// Wires latest-settled-turn regeneration under the shared per-thread TurnSubmitGuard.
function useThreadRegenerateHandler(params: {
  threadId: string;
  execution: TurnExecutionSettings;
  submitGuard: TurnSubmitGuard;
  canRegenerateLatestTurn: boolean;
  pendingRecoveryTurnId: string | null;
  setIsSubmitting: (next: boolean) => void;
  dismissRecoveryTurn: (turnId: string) => void;
}) {
  const {
    threadId,
    execution,
    submitGuard,
    canRegenerateLatestTurn,
    pendingRecoveryTurnId,
    setIsSubmitting,
    dismissRecoveryTurn,
  } = params;
  const { t } = useTranslation();
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);

  return useCallback(
    async (sourceTurnId: string) => {
      await submitRegenerateTurn({
        canRegenerate: canRegenerateLatestTurn,
        guard: submitGuard,
        threadId,
        sourceTurnId,
        execution,
        pendingRecoveryTurnId,
        onSubmittingChange: setIsSubmitting,
        onBeforeSend: () => setThreadSendError(threadId, null),
        onDismissRecovery: dismissRecoveryTurn,
        onFailure: (message) => setThreadSendError(threadId, message),
        fallbackError: t("errors.sendTurnFailed"),
      });
    },
    [
      canRegenerateLatestTurn,
      dismissRecoveryTurn,
      execution,
      pendingRecoveryTurnId,
      setIsSubmitting,
      setThreadSendError,
      submitGuard,
      t,
      threadId,
    ],
  );
}

// Wires recovery continuation, failed-turn retry, and latest-turn regenerate callbacks.
export function useThreadRecoveryAndRetryHandlers(params: {
  threadId: string;
  execution: TurnExecutionSettings;
  submitGuard: TurnSubmitGuard;
  latestTurnId: string | null;
  canConfirmRecovery: boolean;
  canRetryLatestFailedTurn: boolean;
  canRegenerateLatestTurn?: boolean;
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
    canRegenerateLatestTurn = false,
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

  const handleRegenerateTurn = useThreadRegenerateHandler({
    threadId,
    execution,
    submitGuard,
    canRegenerateLatestTurn,
    pendingRecoveryTurnId: pendingRecovery?.turnId ?? null,
    setIsSubmitting,
    dismissRecoveryTurn,
  });

  return { handleConfirmRecovery, handleRetryTurn, handleRegenerateTurn };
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
