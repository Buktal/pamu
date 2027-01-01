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
} from "@pamu/contracts";
import { type RefObject, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  cancelSubagent,
  interruptTurn,
  setThreadExecutionSettings,
} from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import { threadProjectionStore } from "@/agent/projection";
import type {
  ComposerCompactionState,
  ComposerEditorHandle,
} from "@/features/threads/composer";
import { extractErrorMessage } from "@/i18n";
import { useSafeQueryClient } from "@/lib/queryClient";
import {
  persistStickyWorkspaceAndProviderPresets,
  useDraftStore,
} from "@/state";
import type { SubagentRowControls } from "./subagents/SubagentSummaryRow";
import type { ThreadRecoveryBannerModel } from "./submission/recoveryModel";
import {
  deriveThreadActivity,
  type ThreadActivityState,
} from "./submission/threadActivityModel";
import { threadSubmitRegistry } from "./submission/turnSubmitGuard";
import {
  useThreadCompactionActions,
  useThreadRecoveryAndRetryHandlers,
  useThreadSendHandlers,
} from "./submission/useThreadSubmissionHandlers";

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
  activeCompactionTurn?: Turn | null;
  compactionState?: ComposerCompactionState;
  isCompactionStopping?: boolean;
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

interface ThreadExecutionPresetScope {
  workspaceId: string | null;
  instanceId: string;
  modelId: string | null;
  permissionMode: PermissionMode;
}

// Executes a permission mode mutation and persists sticky workspace/provider defaults on success.
async function mutateThreadPermissionMode(params: {
  threadId: string;
  projectedThreadId: string;
  scope: ThreadExecutionPresetScope;
  errorFallback: string;
  queryClient: ReturnType<typeof useSafeQueryClient>;
  setThreadSendError: (threadId: string, message: string | null) => void;
  setBusy: (busy: boolean) => void;
}): Promise<void> {
  params.setBusy(true);
  params.setThreadSendError(params.threadId, null);
  try {
    await setThreadExecutionSettings({
      threadId: params.projectedThreadId,
      permissionMode: params.scope.permissionMode,
    });
    persistStickyWorkspaceAndProviderPresets({
      ...params.scope,
      updateWorkspace: true,
      updateProviderPermission: true,
      queryClient: params.queryClient,
    });
  } catch (error) {
    params.setThreadSendError(
      params.threadId,
      extractErrorMessage(error) || params.errorFallback,
    );
  } finally {
    params.setBusy(false);
  }
}

// Executes a model/reasoning mutation and persists sticky workspace/provider defaults on success.
async function mutateThreadExecutionSettings(params: {
  threadId: string;
  projectedThreadId: string;
  scope: ThreadExecutionPresetScope;
  next: { modelId: string | null; reasoningEffort: string | null };
  errorFallback: string;
  queryClient: ReturnType<typeof useSafeQueryClient>;
  setThreadSendError: (threadId: string, message: string | null) => void;
  setBusy: (busy: boolean) => void;
}): Promise<void> {
  params.setBusy(true);
  params.setThreadSendError(params.threadId, null);
  try {
    await setThreadExecutionSettings({
      threadId: params.projectedThreadId,
      modelId: params.next.modelId,
      reasoningEffort: params.next.reasoningEffort,
    });
    persistStickyWorkspaceAndProviderPresets({
      ...params.scope,
      modelId: params.next.modelId,
      reasoningEffort: params.next.reasoningEffort,
      updateWorkspace: params.next.modelId !== params.scope.modelId,
      updateProviderModelAndEffort: true,
      queryClient: params.queryClient,
    });
  } catch (error) {
    params.setThreadSendError(
      params.threadId,
      extractErrorMessage(error) || params.errorFallback,
    );
  } finally {
    params.setBusy(false);
  }
}

// Coordinates per-thread settings mutations (permission mode, execution settings) and archive restoration.
function useThreadSettingsAndArchiveActions(params: {
  threadId: string;
  projectedThreadId: string;
  workspaceId: string | null;
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  isArchived: boolean;
  exitSettling: boolean;
  onRestoreThread?: (threadId: string) => Promise<Thread | null>;
}) {
  const {
    threadId,
    projectedThreadId,
    workspaceId,
    instanceId,
    permissionMode,
    modelId,
    reasoningEffort,
    isArchived,
    exitSettling,
    onRestoreThread,
  } = params;
  const { t } = useTranslation();
  const queryClient = useSafeQueryClient();
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);
  const [isRestoringArchive, setIsRestoringArchive] = useState(false);
  const [isUpdatingPermissionMode, setIsUpdatingPermissionMode] =
    useState(false);
  const [isUpdatingExecutionSettings, setIsUpdatingExecutionSettings] =
    useState(false);

  const handleRestoreArchived = useCallback(async () => {
    if (!onRestoreThread || isRestoringArchive) return;
    setIsRestoringArchive(true);
    try {
      await onRestoreThread(projectedThreadId);
    } finally {
      setIsRestoringArchive(false);
    }
  }, [isRestoringArchive, onRestoreThread, projectedThreadId]);

  const handleChangePermissionMode = useCallback(
    async (nextMode: PermissionMode) => {
      if (isArchived || exitSettling || isUpdatingPermissionMode) return;
      if (nextMode === permissionMode) return;
      await mutateThreadPermissionMode({
        threadId,
        projectedThreadId,
        scope: { workspaceId, instanceId, modelId, permissionMode: nextMode },
        errorFallback: t("permission.updateFailed"),
        queryClient,
        setThreadSendError,
        setBusy: setIsUpdatingPermissionMode,
      });
    },
    [
      exitSettling,
      instanceId,
      isArchived,
      isUpdatingPermissionMode,
      modelId,
      permissionMode,
      projectedThreadId,
      queryClient,
      setThreadSendError,
      t,
      threadId,
      workspaceId,
    ],
  );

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
      await mutateThreadExecutionSettings({
        threadId,
        projectedThreadId,
        scope: { workspaceId, instanceId, modelId, permissionMode },
        next,
        errorFallback: t("composer.modelPickerUpdateFailed"),
        queryClient,
        setThreadSendError,
        setBusy: setIsUpdatingExecutionSettings,
      });
    },
    [
      exitSettling,
      instanceId,
      isArchived,
      isUpdatingExecutionSettings,
      modelId,
      permissionMode,
      projectedThreadId,
      queryClient,
      reasoningEffort,
      setThreadSendError,
      t,
      threadId,
      workspaceId,
    ],
  );

  return {
    isRestoringArchive,
    isUpdatingPermissionMode,
    isUpdatingExecutionSettings,
    handleRestoreArchived,
    handleChangePermissionMode,
    handleChangeExecutionSettings,
  };
}

// Interrupts the active turn once per turnId, settling cleanly if the turn already finished.
function useActiveTurnInterrupt(
  threadId: string,
  activeTurn: Turn | null,
  canInterrupt: boolean,
  setIsInterrupting: (next: boolean) => void,
) {
  const { t } = useTranslation();
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);
  const interruptInFlightRef = useRef<string | null>(null);

  return useCallback(async (): Promise<boolean> => {
    if (!activeTurn || !canInterrupt) return false;
    if (interruptInFlightRef.current === activeTurn.id) return false;

    interruptInFlightRef.current = activeTurn.id;
    setIsInterrupting(true);
    setThreadSendError(threadId, null);
    try {
      await interruptTurn({ threadId, turnId: activeTurn.id });
      return true;
    } catch (error) {
      if (isTurnNotActiveError(error)) {
        void threadProjectionStore.getState().syncActiveThreadSnapshot();
        return true;
      }
      setThreadSendError(
        threadId,
        extractErrorMessage(error) || t("errors.interruptTurnFailed"),
      );
      return false;
    } finally {
      if (interruptInFlightRef.current === activeTurn.id) {
        interruptInFlightRef.current = null;
      }
      setIsInterrupting(false);
    }
  }, [
    activeTurn,
    canInterrupt,
    setIsInterrupting,
    setThreadSendError,
    t,
    threadId,
  ]);
}

// Memoizes single-source thread activity gates from input flags and transient action states.
function useDerivedThreadActivity(
  params: UseThreadActionsParams,
  worktreeMissing: boolean,
  transient: {
    isSubmitting: boolean;
    isConfirmingRecovery: boolean;
    isInterrupting: boolean;
    retriedFailedTurnId: string | null;
  },
): ThreadActivityState {
  const {
    activeTurn,
    attachmentsCanSubmit,
    exitSettling,
    hasPendingInteraction,
    hasSubmitContent,
    isArchived,
    isInstanceDeleted,
    latestTurnId,
    pendingRecovery,
    workspaceMissing,
  } = params;
  const {
    isSubmitting,
    isConfirmingRecovery,
    isInterrupting,
    retriedFailedTurnId,
  } = transient;

  return useMemo(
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
}

// Evaluates whether a queued direct follow-up prompt can be dispatched immediately.
function canDispatchDirectPrompt(
  params: UseThreadActionsParams,
  worktreeMissing: boolean,
  isSubmitting: boolean,
): boolean {
  return (
    !params.isArchived &&
    !params.isInstanceDeleted &&
    !params.workspaceMissing &&
    !worktreeMissing &&
    !params.exitSettling &&
    !params.hasPendingInteraction &&
    params.activeTurn === null &&
    !isSubmitting
  );
}

// Assembles `useThreadCompactionActions` parameters from `useThreadActions` inputs and local submission flags.
function buildCompactionActionsParams(
  params: UseThreadActionsParams,
  worktreeMissing: boolean,
  isSubmitting: boolean,
  isConfirmingRecovery: boolean,
) {
  return {
    threadId: params.threadId,
    projectedThreadId: params.projectedThreadId,
    activeTurn: params.activeTurn,
    activeCompactionTurn: params.activeCompactionTurn ?? null,
    compactionState: params.compactionState,
    isCompactionStopping: params.isCompactionStopping,
    isArchived: params.isArchived,
    isInstanceDeleted: params.isInstanceDeleted,
    hasPendingInteraction: params.hasPendingInteraction,
    workspaceMissing: params.workspaceMissing,
    worktreeMissing,
    exitSettling: params.exitSettling,
    isSubmitting,
    isConfirmingRecovery,
    compactSupported: params.compactSupported ?? false,
    hasAttachmentsPendingOrReady: params.hasAttachmentsPendingOrReady ?? false,
    hasCompletedTurns: params.hasCompletedTurns ?? false,
    composerEditorRef: params.composerEditorRef,
  };
}

// Coordinates single-source thread activity derivation and turn/thread action handlers.
export function useThreadActions(params: UseThreadActionsParams) {
  const { threadId, projectedThreadId, activeTurn, latestTurnId } = params;
  const worktreeMissing = params.worktreeMissing ?? false;
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isConfirmingRecovery, setIsConfirmingRecovery] = useState(false);
  const [isInterrupting, setIsInterrupting] = useState(false);
  const [retriedFailedTurnId, setRetriedFailedTurnId] = useState<string | null>(
    null,
  );

  const subagentControls = useSubagentCancellation({
    threadId,
    canCancel:
      Boolean(params.subagentCancelSupported) &&
      !params.isArchived &&
      !params.isInstanceDeleted,
    exitSettling: params.exitSettling,
    setThreadSendError,
  });

  const submitGuard = threadSubmitRegistry.get(threadId);
  const { instanceId, permissionMode, modelId, reasoningEffort } = params;
  const execution = useMemo(
    () => ({ instanceId, permissionMode, modelId, reasoningEffort }),
    [instanceId, modelId, permissionMode, reasoningEffort],
  );
  const activity = useDerivedThreadActivity(params, worktreeMissing, {
    isSubmitting,
    isConfirmingRecovery,
    isInterrupting,
    retriedFailedTurnId,
  });
  const handleInterrupt = useActiveTurnInterrupt(
    threadId,
    activeTurn,
    activity.canInterrupt,
    setIsInterrupting,
  );
  const settingsActions = useThreadSettingsAndArchiveActions({
    threadId,
    projectedThreadId,
    workspaceId: params.workspaceId ?? null,
    instanceId,
    permissionMode,
    modelId,
    reasoningEffort,
    isArchived: params.isArchived,
    exitSettling: params.exitSettling,
    onRestoreThread: params.onRestoreThread,
  });
  const compaction = useThreadCompactionActions(
    buildCompactionActionsParams(
      params,
      worktreeMissing,
      isSubmitting,
      isConfirmingRecovery,
    ),
  );
  const recoveryAndRetry = useThreadRecoveryAndRetryHandlers({
    threadId,
    execution,
    submitGuard,
    latestTurnId,
    canConfirmRecovery: activity.canConfirmRecovery,
    canRetryLatestFailedTurn: activity.canRetryLatestFailedTurn,
    canRegenerateLatestTurn: activity.canAcceptTurnSubmission,
    pendingRecovery: params.pendingRecovery,
    setIsSubmitting,
    setIsConfirmingRecovery,
    setRetriedFailedTurnId,
    dismissRecoveryTurn: params.dismissRecoveryTurn,
  });
  const sendHandlers = useThreadSendHandlers({
    threadId,
    workspacePath: params.workspacePath,
    workspaceId: params.workspaceId ?? null,
    worktreePath: params.worktreePath ?? null,
    execution,
    submitGuard,
    canAcceptTurnSubmission: activity.canAcceptTurnSubmission,
    canSendDirectPrompt: canDispatchDirectPrompt(
      params,
      worktreeMissing,
      isSubmitting,
    ),
    pendingRecoveryTurnId: params.pendingRecovery?.turnId ?? null,
    composerEditorRef: params.composerEditorRef,
    readReadyAttachments: params.readReadyAttachments,
    onClearSubmittedAttachments: params.onClearSubmittedAttachments,
    setIsSubmitting,
    dismissRecoveryTurn: params.dismissRecoveryTurn,
    onCompact: compaction.handleCompact,
  });

  return {
    activity,
    submitGuard,
    isSubmitting,
    isConfirmingRecovery,
    isInterrupting,
    ...settingsActions,
    ...compaction,
    retriedFailedTurnId,
    subagentControls,
    handleInterrupt,
    ...recoveryAndRetry,
    ...sendHandlers,
  };
}
