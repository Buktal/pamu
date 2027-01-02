/**
 * React hook building unified rewind dialog openers for both user-turn edit controls
 * and turn-end checkpoint restore cards inside `ThreadView`.
 */

import type { ProviderCapabilities, Turn, Workspace } from "@pamu/contracts";
import { useCallback, useMemo } from "react";
import {
  checkpointRestoreDialogStore,
  isCheckpointRestoreActiveForRoot,
} from "@/features/threads/checkpoints/checkpointRestoreDialogStore";
import type { EditAndResendSource } from "@/features/threads/submission/editAndResend";
import type { ThreadProjectionSummary } from "@/features/threads/submission/useThreadProjectionState";
import { parsePromptSelectionQuotes } from "@/lib/selection-quotes";
import { useSettingsStore } from "@/state";
import {
  type OpenRewindDialogInput,
  openRewindDialog,
} from "./rewindDialogStore";
import {
  evaluateRewindAvailability,
  shouldSkipRewindDialogForTurn,
} from "./rewindModel";

export interface OpenTurnRewindOrLoadPromptParams
  extends Omit<OpenRewindDialogInput, "entryPoint" | "onLoadPromptOnly"> {
  composerEditable: boolean;
  onLoadPromptOnly: (source: EditAndResendSource) => void;
}

// Evaluates turn-level rewind capability and either skips directly to composer edit-and-resend or opens the dialog.
export function openTurnRewindOrLoadPrompt(
  params: OpenTurnRewindOrLoadPromptParams,
): "load_prompt" | "dialog" {
  const restoreInProgress = isCheckpointRestoreActiveForRoot(
    checkpointRestoreDialogStore.getState(),
    params.executionRoot,
  );
  const availability = evaluateRewindAvailability({
    thread: params.thread,
    turns: params.turns,
    targetTurnId: params.targetTurnId,
    workspace: params.workspace,
    executionRoot: params.executionRoot,
    liveCapabilities: params.liveCapabilities,
    hasActiveWork: params.hasActiveWork,
    hasActiveCompaction: params.hasActiveCompaction,
    hasPendingInteraction: params.hasPendingInteraction,
    restoreInProgress,
    availableInstanceIds: params.availableInstanceIds,
    entryPoint: "turn",
  });
  if (shouldSkipRewindDialogForTurn(availability, params.composerEditable)) {
    params.onLoadPromptOnly(params.targetTurnSource);
    return "load_prompt";
  }
  openRewindDialog({
    ...params,
    entryPoint: "turn",
    onLoadPromptOnly: params.composerEditable
      ? params.onLoadPromptOnly
      : undefined,
  });
  return "dialog";
}

export interface UseThreadRewindHandlersParams {
  summary: ThreadProjectionSummary;
  workspace: Workspace | null;
  liveCapabilities: ProviderCapabilities | null;
  composerEditable: boolean;
  onLoadPromptOnly: (source: EditAndResendSource) => void;
}

// Builds stable callbacks opening the unified rewind dialog from either a user turn or a checkpoint card.
export function useThreadRewindHandlers({
  summary,
  workspace,
  liveCapabilities,
  composerEditable,
  onLoadPromptOnly,
}: UseThreadRewindHandlersParams) {
  const providerInstances = useSettingsStore(
    (state) => state.settings.providerInstances,
  );
  const availableInstanceIds = useMemo(
    () => new Set(Object.keys(providerInstances)),
    [providerInstances],
  );
  const executionRoot =
    summary.resolvedExecutionPath ??
    summary.projectedThread.worktreePath ??
    summary.projectedThread.workspace;
  const hasPendingInteraction = summary.pendingRequests.length > 0;
  const hasActiveCompaction = summary.compactionState !== "idle";
  const hasActiveWork =
    summary.anyActiveTurn !== null ||
    hasActiveCompaction ||
    hasPendingInteraction;

  const onOpenRewindFromTurn = useCallback(
    (source: EditAndResendSource) => {
      if (!source.turnId) {
        onLoadPromptOnly(source);
        return;
      }
      openTurnRewindOrLoadPrompt({
        thread: summary.projectedThread,
        turns: summary.turns,
        targetTurnId: source.turnId,
        targetTurnSource: source,
        workspace,
        executionRoot,
        liveCapabilities,
        hasActiveWork,
        hasActiveCompaction,
        hasPendingInteraction,
        availableInstanceIds,
        composerEditable,
        onLoadPromptOnly,
      });
    },
    [
      availableInstanceIds,
      composerEditable,
      executionRoot,
      hasActiveCompaction,
      hasActiveWork,
      hasPendingInteraction,
      liveCapabilities,
      onLoadPromptOnly,
      summary.projectedThread,
      summary.turns,
      workspace,
    ],
  );

  const onOpenRewindFromCheckpoint = useCallback(
    (turn: Turn) => {
      const parsed = parsePromptSelectionQuotes(turn.prompt);
      const targetTurnSource: EditAndResendSource = {
        turnId: turn.id,
        prompt: parsed.visiblePrompt,
        references: turn.references ?? [],
        skills: turn.skills ?? [],
        attachments: turn.attachments ?? [],
        quotes: parsed.quotes,
      };
      openRewindDialog({
        thread: summary.projectedThread,
        turns: summary.turns,
        targetTurnId: turn.id,
        targetTurnSource,
        workspace,
        executionRoot,
        liveCapabilities,
        hasActiveWork,
        hasActiveCompaction,
        hasPendingInteraction,
        availableInstanceIds,
        entryPoint: "checkpoint",
        onLoadPromptOnly: composerEditable ? onLoadPromptOnly : undefined,
      });
    },
    [
      availableInstanceIds,
      composerEditable,
      executionRoot,
      hasActiveCompaction,
      hasActiveWork,
      hasPendingInteraction,
      liveCapabilities,
      onLoadPromptOnly,
      summary.projectedThread,
      summary.turns,
      workspace,
    ],
  );

  return {
    onOpenRewindFromTurn,
    onOpenRewindFromCheckpoint,
  };
}
