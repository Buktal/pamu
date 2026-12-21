/**
 * React hook managing HomeView's per-draft Worktree selection, `pamu:start-thread-in-worktree`
 * external handoff consumption, and the new-Worktree creation progress & 3-way recovery lifecycle.
 */

import type {
  TurnAttachmentMeta,
  Workspace,
  WorkspaceReference,
} from "@pamu/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  consumePendingStartInWorktree,
  subscribeStartThreadInWorktree,
} from "@/features/workspace/worktreeShared";
import type { ComposerRichDraftPayload } from "@/state";
import {
  continuePendingCreationInMainWorkspace,
  executeNewWorktreeThreadLaunch,
  type FailedWorktreeTurnHandoffParams,
  requestCancelWorktreeCreation,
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
  promptText: string;
  richDraft: ComposerRichDraftPayload | null;
  hasDraft: boolean;
  attachments: TurnAttachmentMeta[];
  references: WorkspaceReference[];
  execution: PendingCreationExecutionSettings;
}

export interface UseHomeWorktreeStateParams {
  activeWorkspaceId: string | null;
  onClearSubmittedHomeDraft: () => void;
  onClearSubmittedHomeAttachments: () => void;
  onRestoreHomeDraft: (
    promptText: string,
    richDraft: ComposerRichDraftPayload | null,
  ) => void;
  onHandoffFailedSubmission?: (params: FailedWorktreeTurnHandoffParams) => void;
}

// Derives initial Home Worktree selection, honoring any buffered "start thread in worktree" handoff.
function resolveInitialWorktreeSelection(
  workspaceId: string | null,
): HomeWorktreeSelection {
  const handoffPath = consumePendingStartInWorktree(workspaceId);
  if (handoffPath) {
    return { enabled: true, mode: "existing", worktreePath: handoffPath };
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

  useEffect(() => {
    const handoffPath = consumePendingStartInWorktree(activeWorkspaceId);
    if (handoffPath) {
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
  }, [activeWorkspaceId, setWorktreeSelection]);

  useEffect(() => {
    return subscribeStartThreadInWorktree((detail) => {
      const consumed = consumePendingStartInWorktree(detail.workspaceId);
      setWorktreeSelection({
        enabled: true,
        mode: "existing",
        worktreePath: consumed ?? detail.worktreePath,
      });
      setPendingCreation(null);
    });
  }, [setPendingCreation, setWorktreeSelection]);
}

// Coordinates per-draft Worktree selection, Manage-Worktrees handoff, and new-Worktree creation recovery.
export function useHomeWorktreeState({
  activeWorkspaceId,
  onClearSubmittedHomeDraft,
  onClearSubmittedHomeAttachments,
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

  const pendingPayloadRef = useRef<{
    attachments: TurnAttachmentMeta[];
    references: WorkspaceReference[];
  }>({ attachments: [], references: [] });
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

  // Runs one new-Worktree launch attempt and updates live creation stage progress or terminal recovery state.
  const runCreationAttempt = useCallback(
    async (
      operationId: string,
      request: StartNewWorktreeCreationRequest,
    ): Promise<void> => {
      pendingPayloadRef.current = {
        attachments: request.attachments,
        references: request.references,
      };
      setCreationActionBusy(true);
      setPendingCreation(createInitialPendingCreation(operationId, request));

      const outcome = await executeNewWorktreeThreadLaunch({
        operationId,
        workspace: request.workspace,
        startRef: request.startRef,
        branchName: request.branchName,
        promptText: request.promptText,
        richDraft: request.richDraft,
        hasDraft: request.hasDraft,
        execution: request.execution,
        attachments: request.attachments,
        references: request.references,
        onProgress: (record) => {
          if (!mountedRef.current) return;
          setPendingCreation((prev) =>
            prev ? applyCreationProgressRecord(prev, record) : prev,
          );
        },
        onPhaseChange: (phase) => {
          if (!mountedRef.current) return;
          setPendingCreation((prev) =>
            prev && prev.operationId === operationId
              ? { ...prev, phase }
              : prev,
          );
        },
        onThreadCreatedAndCleared: () => {
          onClearSubmittedHomeDraft();
        },
        onFirstTurnSucceeded: (_thread, hasAttachments) => {
          if (hasAttachments) {
            onClearSubmittedHomeAttachments();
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
        applyTerminalLaunchOutcome(prev, operationId, outcome),
      );
    },
    [
      onClearSubmittedHomeAttachments,
      onClearSubmittedHomeDraft,
      onHandoffFailedSubmission,
    ],
  );

  // Initiates a fresh managed Worktree creation stage from HomeView submission.
  const startNewWorktreeCreation = useCallback(
    (request: StartNewWorktreeCreationRequest) => {
      void runCreationAttempt(crypto.randomUUID(), request);
    },
    [runCreationAttempt],
  );

  // Requests backend cancellation of the currently running Worktree creation operation.
  const cancelPendingCreation = useCallback(() => {
    if (pendingCreation?.phase !== "creating" || pendingCreation.cancelling) {
      return;
    }
    setPendingCreation((prev) => (prev ? { ...prev, cancelling: true } : prev));
    void requestCancelWorktreeCreation(pendingCreation.operationId);
  }, [pendingCreation]);

  // Retries the failed or cancelled Worktree creation with a fresh operation ID.
  const retryPendingCreation = useCallback(() => {
    if (!pendingCreation || creationActionBusy) return;
    void runCreationAttempt(crypto.randomUUID(), {
      workspace: pendingCreation.workspace,
      startRef: pendingCreation.startRef,
      branchName: pendingCreation.branchName,
      promptText: pendingCreation.promptText,
      richDraft: pendingCreation.richDraft,
      hasDraft: pendingCreation.hasDraft,
      attachments: pendingPayloadRef.current.attachments,
      references: pendingPayloadRef.current.references,
      execution: pendingCreation.execution,
    });
  }, [creationActionBusy, pendingCreation, runCreationAttempt]);

  // Recovers by creating the thread in the workspace main root instead of a Worktree.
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
        onClearSubmittedHomeDraft();
      },
      onFirstTurnSucceeded: (_thread, hasAttachments) => {
        if (hasAttachments) {
          onClearSubmittedHomeAttachments();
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
    onClearSubmittedHomeAttachments,
    onClearSubmittedHomeDraft,
    onHandoffFailedSubmission,
    pendingCreation,
  ]);

  // Discards the failed creation view and restores the user's draft back into HomeView's composer.
  const discardPendingCreationAndRestoreDraft = useCallback(() => {
    if (!pendingCreation || creationActionBusy) return;
    const { promptText, richDraft } = pendingCreation;
    setPendingCreation(null);
    onRestoreHomeDraft(promptText, richDraft);
  }, [creationActionBusy, onRestoreHomeDraft, pendingCreation]);

  return {
    worktreeSelection,
    setWorktreeSelection,
    pendingCreation,
    creationActionBusy,
    startNewWorktreeCreation,
    cancelPendingCreation,
    retryPendingCreation,
    continuePendingInMainWorkspace,
    discardPendingCreationAndRestoreDraft,
  };
}
