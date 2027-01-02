/**
 * React hook managing HomeView's per-draft Worktree selection, `useWorkbenchSyncStore`
 * `pendingStartInWorktree` handoff consumption, and the new-Worktree creation progress & 3-way recovery lifecycle.
 */

import type {
  Thread,
  TurnAttachmentMeta,
  Workspace,
  WorkspaceReference,
  WorktreeCreationRecord,
} from "@pamu/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type ComposerRichDraftPayload,
  useNavigationStore,
  useWorkbenchSyncStore,
} from "@/state";
import {
  continuePendingCreationInMainWorkspace,
  executeNewWorktreeThreadLaunch,
  executePullRequestWorktreeLaunch,
  type FailedWorktreeTurnHandoffParams,
  requestCancelWorktreeCreation,
  requestStopWorktreeSetup,
  type WorktreeThreadLaunchOutcome,
} from "./worktreeCreationFlow";
import {
  applyCreationProgressRecord,
  createDefaultHomeWorktreeSelection,
  type HomeWorktreeSelection,
  type PendingCreationExecutionSettings,
  type PendingWorktreeCreationState,
} from "./worktreeCreationModel";

/** Captured Home draft & strategy snapshot handed into the new-Worktree creation stage. */
export interface StartNewWorktreeCreationRequest {
  workspace: Workspace;
  startRef: string | null;
  branchName: string | null;
  prReference?: string | null;
  promptText: string;
  richDraft: ComposerRichDraftPayload | null;
  hasDraft: boolean;
  attachments: TurnAttachmentMeta[];
  references: WorkspaceReference[];
  execution: PendingCreationExecutionSettings;
}

export interface UseHomeWorktreeStateParams {
  activeWorkspaceId: string | null;
  onClearSubmittedHomeDraft: (workspaceId?: string | null) => void;
  onClearSubmittedHomeAttachments: (workspaceId?: string | null) => void;
  onClearSubmittedHomeQuotes?: (workspaceId?: string | null) => void;
  onRestoreHomeDraft: (
    promptText: string,
    richDraft: ComposerRichDraftPayload | null,
    workspaceId?: string | null,
  ) => void;
  onHandoffFailedSubmission?: (params: FailedWorktreeTurnHandoffParams) => void;
}

interface PendingPayloadSnapshot {
  attachments: TurnAttachmentMeta[];
  references: WorkspaceReference[];
}

// Peeks initial Home Worktree selection without mutating Zustand during render (StrictMode-safe).
export function resolveInitialWorktreeSelection(
  workspaceId: string | null,
): HomeWorktreeSelection {
  const pending = useWorkbenchSyncStore.getState().pendingStartInWorktree;
  if (workspaceId && pending && pending.workspaceId === workspaceId) {
    return {
      enabled: true,
      mode: "existing",
      worktreePath: pending.worktreePath,
    };
  }
  return createDefaultHomeWorktreeSelection();
}

// Builds the fresh `creating` stage state snapshot from one Home submission request.
function createInitialPendingCreation(
  operationId: string,
  request: StartNewWorktreeCreationRequest,
): PendingWorktreeCreationState {
  return {
    operationId,
    workspace: request.workspace,
    startRef: request.startRef,
    branchName: request.branchName,
    prReference: request.prReference ?? null,
    promptText: request.promptText,
    richDraft: request.richDraft,
    hasDraft: request.hasDraft,
    execution: request.execution,
    phase: "creating",
    output: "",
    resolvedBranchName: request.branchName,
    errorMessage: null,
    errorId: null,
    failureCode: null,
    cancelling: false,
    activeSetupTerminalId: null,
    cancellingSetup: false,
  };
}

// Applies a failed/cancelled launch outcome onto the matching pending creation state.
function applyTerminalLaunchOutcome(
  prev: PendingWorktreeCreationState | null,
  operationId: string,
  outcome: Exclude<WorktreeThreadLaunchOutcome, { status: "completed" }>,
): PendingWorktreeCreationState | null {
  if (!prev || prev.operationId !== operationId) return prev;
  return {
    ...prev,
    phase: outcome.status,
    errorMessage: outcome.errorMessage,
    errorId: outcome.errorId,
    failureCode: outcome.failureCode,
    cancelling: false,
  };
}

// Keeps Home Worktree selection synchronized with workspace switches and live cross-feature handoff events.
function useHomeWorktreeSelectionSync(
  activeWorkspaceId: string | null,
  setWorktreeSelection: React.Dispatch<
    React.SetStateAction<HomeWorktreeSelection>
  >,
  setPendingCreation: React.Dispatch<
    React.SetStateAction<PendingWorktreeCreationState | null>
  >,
): void {
  const prevWorkspaceIdRef = useRef<string | null>(activeWorkspaceId);
  const homeComposerFocusNonce = useNavigationStore(
    (state) => state.homeComposerFocusNonce,
  );
  const prevFocusNonceRef = useRef(homeComposerFocusNonce);

  useEffect(() => {
    const handoffPath = useWorkbenchSyncStore
      .getState()
      .consumePendingStartInWorktree(activeWorkspaceId);
    if (handoffPath) {
      prevFocusNonceRef.current = homeComposerFocusNonce;
      setWorktreeSelection({
        enabled: true,
        mode: "existing",
        worktreePath: handoffPath,
      });
      prevWorkspaceIdRef.current = activeWorkspaceId;
      return;
    }
    if (prevWorkspaceIdRef.current !== activeWorkspaceId) {
      prevWorkspaceIdRef.current = activeWorkspaceId;
      setWorktreeSelection(createDefaultHomeWorktreeSelection());
    }
    if (
      homeComposerFocusNonce !== prevFocusNonceRef.current &&
      homeComposerFocusNonce > 0
    ) {
      prevFocusNonceRef.current = homeComposerFocusNonce;
      setWorktreeSelection(createDefaultHomeWorktreeSelection());
      setPendingCreation((prev) =>
        prev?.phase === "creating" ||
        prev?.phase === "running_setup" ||
        prev?.phase === "starting_session"
          ? prev
          : null,
      );
    }
  }, [
    activeWorkspaceId,
    homeComposerFocusNonce,
    setPendingCreation,
    setWorktreeSelection,
  ]);

  useEffect(() => {
    return useWorkbenchSyncStore.subscribe((state, prev) => {
      const req = state.pendingStartInWorktree;
      if (!req || req === prev.pendingStartInWorktree) return;
      const consumed = state.consumePendingStartInWorktree(req.workspaceId);
      prevWorkspaceIdRef.current = req.workspaceId;
      setWorktreeSelection({
        enabled: true,
        mode: "existing",
        worktreePath: consumed ?? req.worktreePath,
      });
      setPendingCreation(null);
    });
  }, [setPendingCreation, setWorktreeSelection]);
}

interface WorktreeCreationSharedParams {
  pendingCreation: PendingWorktreeCreationState | null;
  creationActionBusy: boolean;
  pendingPayloadRef: React.RefObject<PendingPayloadSnapshot>;
  skipSetupWaitResolveRef: React.RefObject<(() => void) | null>;
  mountedRef: React.RefObject<boolean>;
  setWorktreeSelection: React.Dispatch<
    React.SetStateAction<HomeWorktreeSelection>
  >;
  setPendingCreation: React.Dispatch<
    React.SetStateAction<PendingWorktreeCreationState | null>
  >;
  setCreationActionBusy: React.Dispatch<React.SetStateAction<boolean>>;
  onClearSubmittedHomeDraft: (workspaceId?: string | null) => void;
  onClearSubmittedHomeAttachments: (workspaceId?: string | null) => void;
  onClearSubmittedHomeQuotes?: (workspaceId?: string | null) => void;
  onHandoffFailedSubmission?: (params: FailedWorktreeTurnHandoffParams) => void;
}

// Runs one new-Worktree launch attempt and updates live creation progress or terminal recovery state.
async function executeCreationAttempt(
  params: Pick<
    WorktreeCreationSharedParams,
    | "pendingPayloadRef"
    | "skipSetupWaitResolveRef"
    | "mountedRef"
    | "setWorktreeSelection"
    | "setPendingCreation"
    | "setCreationActionBusy"
    | "onClearSubmittedHomeDraft"
    | "onClearSubmittedHomeAttachments"
    | "onClearSubmittedHomeQuotes"
    | "onHandoffFailedSubmission"
  >,
  operationId: string,
  request: StartNewWorktreeCreationRequest,
): Promise<void> {
  params.pendingPayloadRef.current = {
    attachments: request.attachments,
    references: request.references,
  };
  let resolveSkip: (() => void) | null = null;
  const skipWaitSignal = new Promise<void>((resolve) => {
    resolveSkip = resolve;
  });
  params.skipSetupWaitResolveRef.current = resolveSkip;
  params.setCreationActionBusy(true);
  params.setPendingCreation(createInitialPendingCreation(operationId, request));

  const sharedLaunchCallbacks = {
    operationId,
    workspace: request.workspace,
    promptText: request.promptText,
    richDraft: request.richDraft,
    hasDraft: request.hasDraft,
    execution: request.execution,
    attachments: request.attachments,
    references: request.references,
    skipWaitSignal,
    onProgress: (record: WorktreeCreationRecord) => {
      if (!params.mountedRef.current) return;
      params.setPendingCreation((prev) =>
        prev ? applyCreationProgressRecord(prev, record) : prev,
      );
    },
    onPhaseChange: (phase: "running_setup" | "starting_session") => {
      if (!params.mountedRef.current) return;
      params.setPendingCreation((prev) =>
        prev && prev.operationId === operationId ? { ...prev, phase } : prev,
      );
    },
    onSetupStarted: (terminalId: string) => {
      if (!params.mountedRef.current) return;
      params.setPendingCreation((prev) =>
        prev && prev.operationId === operationId
          ? {
              ...prev,
              activeSetupTerminalId: terminalId,
              cancellingSetup: false,
            }
          : prev,
      );
    },
    onThreadCreatedAndCleared: () => {
      params.onClearSubmittedHomeDraft(request.workspace.id);
    },
    onFirstTurnSucceeded: (_thread: Thread, hasAttachments: boolean) => {
      if (hasAttachments) {
        params.onClearSubmittedHomeAttachments(request.workspace.id);
      }
      if (request.hasDraft) {
        params.onClearSubmittedHomeQuotes?.(request.workspace.id);
      }
    },
    onHandoffFailedSubmission: params.onHandoffFailedSubmission,
  };

  const outcome = request.prReference
    ? await executePullRequestWorktreeLaunch({
        ...sharedLaunchCallbacks,
        prReference: request.prReference,
      })
    : await executeNewWorktreeThreadLaunch({
        ...sharedLaunchCallbacks,
        startRef: request.startRef,
        branchName: request.branchName,
      });

  if (!params.mountedRef.current) return;
  params.skipSetupWaitResolveRef.current = null;
  params.setCreationActionBusy(false);

  if (outcome.status === "completed") {
    params.setPendingCreation(null);
    params.setWorktreeSelection(createDefaultHomeWorktreeSelection());
    return;
  }
  params.setPendingCreation((prev) =>
    applyTerminalLaunchOutcome(prev, operationId, outcome),
  );
}

// Owns new-Worktree launch execution, progress tracking, cancellation, and retry actions.
function useWorktreeCreationRunner(params: WorktreeCreationSharedParams) {
  const {
    pendingCreation,
    creationActionBusy,
    pendingPayloadRef,
    skipSetupWaitResolveRef,
    mountedRef,
    setWorktreeSelection,
    setPendingCreation,
    setCreationActionBusy,
    onClearSubmittedHomeDraft,
    onClearSubmittedHomeAttachments,
    onClearSubmittedHomeQuotes,
    onHandoffFailedSubmission,
  } = params;

  const runCreationAttempt = useCallback(
    (operationId: string, request: StartNewWorktreeCreationRequest) =>
      executeCreationAttempt(
        {
          pendingPayloadRef,
          skipSetupWaitResolveRef,
          mountedRef,
          setWorktreeSelection,
          setPendingCreation,
          setCreationActionBusy,
          onClearSubmittedHomeDraft,
          onClearSubmittedHomeAttachments,
          onClearSubmittedHomeQuotes,
          onHandoffFailedSubmission,
        },
        operationId,
        request,
      ),
    [
      mountedRef,
      skipSetupWaitResolveRef,
      onClearSubmittedHomeAttachments,
      onClearSubmittedHomeDraft,
      onClearSubmittedHomeQuotes,
      onHandoffFailedSubmission,
      pendingPayloadRef,
      setCreationActionBusy,
      setPendingCreation,
      setWorktreeSelection,
    ],
  );

  const startNewWorktreeCreation = useCallback(
    (request: StartNewWorktreeCreationRequest) => {
      void runCreationAttempt(crypto.randomUUID(), request);
    },
    [runCreationAttempt],
  );

  const cancelPendingCreation = useCallback(() => {
    if (pendingCreation?.phase !== "creating" || pendingCreation.cancelling) {
      return;
    }
    setPendingCreation((prev) => (prev ? { ...prev, cancelling: true } : prev));
    void requestCancelWorktreeCreation(pendingCreation.operationId);
  }, [pendingCreation, setPendingCreation]);

  const cancelActiveSetup = useCallback(() => {
    const terminalId = pendingCreation?.activeSetupTerminalId;
    if (
      pendingCreation?.phase !== "running_setup" ||
      !terminalId ||
      pendingCreation.cancellingSetup
    ) {
      return;
    }
    setPendingCreation((prev) =>
      prev ? { ...prev, cancellingSetup: true } : prev,
    );
    void requestStopWorktreeSetup(terminalId);
  }, [pendingCreation, setPendingCreation]);

  const skipSetupWait = useCallback(() => {
    if (pendingCreation?.phase !== "running_setup") return;
    const resolve = skipSetupWaitResolveRef.current;
    skipSetupWaitResolveRef.current = null;
    resolve?.();
  }, [pendingCreation, skipSetupWaitResolveRef]);

  const retryPendingCreation = useCallback(() => {
    if (!pendingCreation || creationActionBusy) return;
    void runCreationAttempt(crypto.randomUUID(), {
      workspace: pendingCreation.workspace,
      startRef: pendingCreation.startRef,
      branchName: pendingCreation.branchName,
      prReference: pendingCreation.prReference ?? null,
      promptText: pendingCreation.promptText,
      richDraft: pendingCreation.richDraft,
      hasDraft: pendingCreation.hasDraft,
      attachments: pendingPayloadRef.current.attachments,
      references: pendingPayloadRef.current.references,
      execution: pendingCreation.execution,
    });
  }, [
    creationActionBusy,
    pendingCreation,
    pendingPayloadRef,
    runCreationAttempt,
  ]);

  return {
    startNewWorktreeCreation,
    cancelPendingCreation,
    cancelActiveSetup,
    skipSetupWait,
    retryPendingCreation,
  };
}

// Owns main-workspace fallback continuation and draft restoration after failed Worktree creation.
function useWorktreeCreationRecovery(
  params: Omit<WorktreeCreationSharedParams, "skipSetupWaitResolveRef"> & {
    onRestoreHomeDraft: (
      promptText: string,
      richDraft: ComposerRichDraftPayload | null,
      workspaceId?: string | null,
    ) => void;
  },
) {
  const {
    pendingCreation,
    creationActionBusy,
    pendingPayloadRef,
    mountedRef,
    setWorktreeSelection,
    setPendingCreation,
    setCreationActionBusy,
    onClearSubmittedHomeDraft,
    onClearSubmittedHomeAttachments,
    onClearSubmittedHomeQuotes,
    onRestoreHomeDraft,
    onHandoffFailedSubmission,
  } = params;

  const continuePendingInMainWorkspace = useCallback(async () => {
    if (!pendingCreation || creationActionBusy) return;
    setCreationActionBusy(true);
    const outcome = await continuePendingCreationInMainWorkspace({
      workspace: pendingCreation.workspace,
      promptText: pendingCreation.promptText,
      richDraft: pendingCreation.richDraft,
      hasDraft: pendingCreation.hasDraft,
      execution: pendingCreation.execution,
      attachments: pendingPayloadRef.current.attachments,
      references: pendingPayloadRef.current.references,
      onThreadCreatedAndCleared: () => {
        onClearSubmittedHomeDraft(pendingCreation.workspace.id);
      },
      onFirstTurnSucceeded: (_thread, hasAttachments) => {
        if (hasAttachments) {
          onClearSubmittedHomeAttachments(pendingCreation.workspace.id);
        }
        if (pendingCreation.hasDraft) {
          onClearSubmittedHomeQuotes?.(pendingCreation.workspace.id);
        }
      },
      onHandoffFailedSubmission,
    });
    if (!mountedRef.current) return;
    setCreationActionBusy(false);

    if (outcome.status === "completed") {
      setPendingCreation(null);
      setWorktreeSelection(createDefaultHomeWorktreeSelection());
      return;
    }
    setPendingCreation((prev) =>
      prev
        ? {
            ...prev,
            phase: "failed",
            errorMessage: outcome.errorMessage,
            errorId: outcome.errorId,
            failureCode: outcome.failureCode,
          }
        : prev,
    );
  }, [
    creationActionBusy,
    mountedRef,
    onClearSubmittedHomeAttachments,
    onClearSubmittedHomeDraft,
    onClearSubmittedHomeQuotes,
    onHandoffFailedSubmission,
    pendingCreation,
    pendingPayloadRef,
    setCreationActionBusy,
    setPendingCreation,
    setWorktreeSelection,
  ]);

  const discardPendingCreationAndRestoreDraft = useCallback(() => {
    if (!pendingCreation || creationActionBusy) return;
    const { promptText, richDraft, workspace } = pendingCreation;
    setPendingCreation(null);
    onRestoreHomeDraft(promptText, richDraft, workspace.id);
  }, [
    creationActionBusy,
    onRestoreHomeDraft,
    pendingCreation,
    setPendingCreation,
  ]);

  return {
    continuePendingInMainWorkspace,
    discardPendingCreationAndRestoreDraft,
  };
}

// Coordinates per-draft Worktree selection, Manage-Worktrees handoff, and new-Worktree creation recovery.
export function useHomeWorktreeState({
  activeWorkspaceId,
  onClearSubmittedHomeDraft,
  onClearSubmittedHomeAttachments,
  onClearSubmittedHomeQuotes,
  onRestoreHomeDraft,
  onHandoffFailedSubmission,
}: UseHomeWorktreeStateParams) {
  const [worktreeSelection, setWorktreeSelection] =
    useState<HomeWorktreeSelection>(() =>
      resolveInitialWorktreeSelection(activeWorkspaceId),
    );
  const [pendingCreation, setPendingCreation] =
    useState<PendingWorktreeCreationState | null>(null);
  const [creationActionBusy, setCreationActionBusy] = useState(false);

  const pendingPayloadRef = useRef<PendingPayloadSnapshot>({
    attachments: [],
    references: [],
  });
  const skipSetupWaitResolveRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useHomeWorktreeSelectionSync(
    activeWorkspaceId,
    setWorktreeSelection,
    setPendingCreation,
  );

  const runner = useWorktreeCreationRunner({
    pendingCreation,
    creationActionBusy,
    pendingPayloadRef,
    skipSetupWaitResolveRef,
    mountedRef,
    setWorktreeSelection,
    setPendingCreation,
    setCreationActionBusy,
    onClearSubmittedHomeDraft,
    onClearSubmittedHomeAttachments,
    onClearSubmittedHomeQuotes,
    onHandoffFailedSubmission,
  });

  const recovery = useWorktreeCreationRecovery({
    pendingCreation,
    creationActionBusy,
    pendingPayloadRef,
    mountedRef,
    setWorktreeSelection,
    setPendingCreation,
    setCreationActionBusy,
    onClearSubmittedHomeDraft,
    onClearSubmittedHomeAttachments,
    onClearSubmittedHomeQuotes,
    onRestoreHomeDraft,
    onHandoffFailedSubmission,
  });

  return {
    worktreeSelection,
    setWorktreeSelection,
    pendingCreation,
    creationActionBusy,
    ...runner,
    ...recovery,
  };
}
