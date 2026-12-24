/**
 * Pure prop and capability derivation helpers for `ThreadView`.
 * Keeps `ThreadView.tsx` focused on React view composition while holding pure logic helpers under 100 lines.
 */

import type {
  ProviderCapabilities,
  Thread,
  ThreadSnapshot,
} from "@pamu/contracts";
import type { ReactNode, RefObject } from "react";
import type { ComposerEditorHandle } from "@/features/threads/composer";
import type {
  PendingProviderSwitchDraft,
  ThreadProviderSwitchBinding,
} from "@/features/threads/provider-switch";
import { getDefaultProviderCapabilities } from "@/lib/providerDescriptors";
import { useNavigationStore } from "@/state";
import type { ThreadFollowupQueueControls } from "./submission/followupQueueStore";
import type { findPendingThreadRecovery } from "./submission/recoveryModel";
import type { useThreadComposerSession } from "./submission/useThreadComposerSession";
import type { ThreadProjectionSummary } from "./submission/useThreadProjectionState";
import type { ThreadComposerAreaProps } from "./ThreadComposerArea";
import type { useThreadActions } from "./useThreadActions";

export interface ComposerExtensionsRenderParams {
  workspaceId: string | null;
  worktreePath: string | null;
  providerInstanceId: string;
  externalMcpSupported: boolean;
  disabled: boolean;
}

export interface BuildThreadComposerPropsInput {
  summary: ThreadProjectionSummary;
  resolvedCapabilities: ProviderCapabilities;
  providerSwitch: ThreadProviderSwitchBinding;
  actions: ReturnType<typeof useThreadActions>;
  session: ReturnType<typeof useThreadComposerSession>;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  isRebuildingWorktree: boolean;
  exitSettling: boolean;
  canRestoreArchived: boolean;
  promptHistory: readonly string[];
  followupQueue: ThreadFollowupQueueControls;
  hasPendingRecovery: boolean;
  onRebuildWorktree: () => Promise<void>;
  onOpenProviderSettings: (instanceId: string) => void;
  renderComposerExtensions?: (
    params: ComposerExtensionsRenderParams,
  ) => ReactNode;
}

// Resolves the provider instance identifier that should receive persisted execution defaults for a thread.
export function resolveThreadExecutionInstanceId(thread: Thread): string {
  return thread.instanceId ?? thread.provider.provider;
}

// Resolves thread composer capabilities, prioritizing the staged switch target over the bound thread.
export function resolveThreadComposerCapabilities(
  thread: Thread,
  snapshot: ThreadSnapshot | null,
  pendingSwitchDraft?: Pick<
    PendingProviderSwitchDraft,
    "targetInstanceId" | "targetProvider"
  > | null,
  instanceCapabilities?: Readonly<Record<string, ProviderCapabilities>>,
  driverCapabilities?: Readonly<Record<string, ProviderCapabilities>>,
): ProviderCapabilities {
  if (pendingSwitchDraft) {
    return (
      instanceCapabilities?.[pendingSwitchDraft.targetInstanceId] ??
      driverCapabilities?.[pendingSwitchDraft.targetProvider] ??
      getDefaultProviderCapabilities(pendingSwitchDraft.targetProvider)
    );
  }
  const boundInstanceId = resolveThreadExecutionInstanceId(thread);
  return (
    snapshot?.capabilities ??
    instanceCapabilities?.[boundInstanceId] ??
    driverCapabilities?.[thread.provider.provider] ??
    getDefaultProviderCapabilities(thread.provider.provider)
  );
}

// Assembles the `useThreadActions` argument object from derived thread projection, switch, and session state.
export function buildThreadActionsParams(params: {
  threadId: string;
  summary: ThreadProjectionSummary;
  providerSwitch: ThreadProviderSwitchBinding;
  resolvedCapabilities: ProviderCapabilities;
  effectiveDeletedBlock: boolean;
  exitSettling: boolean;
  session: ReturnType<typeof useThreadComposerSession>;
  pendingRecovery: ReturnType<typeof findPendingThreadRecovery>;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  dismissRecoveryTurn: (turnId: string) => void;
  onRestoreThread?: (threadId: string) => Promise<Thread | null>;
}) {
  const { summary, providerSwitch, resolvedCapabilities, session } = params;
  const { projectedThread, pendingRequests } = summary;
  return {
    threadId: params.threadId,
    projectedThreadId: projectedThread.id,
    workspacePath: summary.resolvedExecutionPath,
    workspaceId: summary.threadWorkspaceId,
    worktreePath: summary.threadWorktreePath,
    instanceId: providerSwitch.draft
      ? providerSwitch.effectiveInstanceId
      : resolveThreadExecutionInstanceId(projectedThread),
    permissionMode: projectedThread.permissionMode,
    modelId: providerSwitch.effectiveModelId,
    reasoningEffort: providerSwitch.effectiveReasoningEffort,
    activeTurn: summary.activeTurn,
    latestTurnId: summary.latestTurnId,
    isArchived: summary.isArchived,
    isInstanceDeleted: params.effectiveDeletedBlock,
    hasPendingInteraction: pendingRequests.length > 0,
    workspaceMissing: summary.workspaceMissing,
    worktreeMissing: summary.worktreeMissing,
    exitSettling: params.exitSettling,
    hasSubmitContent: session.hasSubmitContent,
    attachmentsCanSubmit: session.attachments.guard.canSubmit,
    hasAttachmentsPendingOrReady: session.attachments.items.length > 0,
    compactSupported: resolvedCapabilities.compact,
    subagentCancelSupported: resolvedCapabilities.subagentCancel,
    hasCompletedTurns: summary.hasCompletedTurns,
    readReadyAttachments: session.readReadyAttachments,
    onClearSubmittedAttachments: session.attachments.clearSubmittedAttachments,
    pendingRecovery: params.pendingRecovery,
    composerEditorRef: params.composerEditorRef,
    dismissRecoveryTurn: params.dismissRecoveryTurn,
    onRestoreThread: params.onRestoreThread,
  };
}

// Builds callback handlers for `ThreadComposerAreaProps` without bloating the main prop assembler.
function buildThreadComposerCallbacks(
  params: BuildThreadComposerPropsInput,
): Pick<
  ThreadComposerAreaProps,
  | "onRestoreArchived"
  | "onRebuildWorktree"
  | "onOpenProviderSettings"
  | "onPermissionModeChange"
  | "onExecutionSettingsChange"
  | "onDraftChange"
  | "onDismissDraftTruncated"
  | "onDismissDraftError"
  | "onFlushDraft"
  | "onDismissSendError"
  | "onInterrupt"
  | "onSend"
  | "onCompact"
  | "onCancelCompaction"
  | "onRetryTurn"
  | "onOpenFullUsageStats"
> {
  const { actions, providerSwitch, session } = params;
  return {
    onRestoreArchived: () => void actions.handleRestoreArchived(),
    onRebuildWorktree: () => void params.onRebuildWorktree(),
    onOpenProviderSettings: () =>
      params.onOpenProviderSettings(providerSwitch.effectiveInstanceId),
    onPermissionModeChange: (mode) =>
      void actions.handleChangePermissionMode(mode),
    onExecutionSettingsChange: (next) => {
      if (!providerSwitch.handleExecutionSettingsOverride(next)) {
        void actions.handleChangeExecutionSettings(next);
      }
    },
    onDraftChange: (change) =>
      session.applyDraftChange(change, actions.submitGuard.onDraftChanged),
    onDismissDraftTruncated: session.dismissDraftTruncated,
    onDismissDraftError: session.dismissDraftError,
    onFlushDraft: session.flushDraft,
    onDismissSendError: session.dismissSendError,
    onInterrupt: () => void actions.handleInterrupt(),
    onSend: () =>
      void providerSwitch.runWithCommittedSwitch(actions.handleSend),
    onCompact: () => void actions.handleCompact(),
    onCancelCompaction: () => void actions.handleCancelCompaction(),
    onRetryTurn: (turnId, prompt) =>
      void actions.handleRetryTurn(turnId, prompt),
    onOpenFullUsageStats: () =>
      useNavigationStore.getState().openUsageSettings("app-usage"),
  };
}

// Assembles `ThreadComposerAreaProps` from resolved thread projection, session, switch, and action bindings.
export function buildThreadComposerProps(
  params: BuildThreadComposerPropsInput,
): ThreadComposerAreaProps {
  const { summary, providerSwitch, actions, session } = params;
  const { projectedThread, turns, pendingRequests } = summary;
  return {
    thread: projectedThread,
    workspacePath: summary.resolvedExecutionPath,
    workspaceId: summary.threadWorkspaceId,
    worktreePath: summary.threadWorktreePath,
    providerLabel: providerSwitch.effectiveProviderLabel,
    providerCapabilities: params.resolvedCapabilities,
    providerSwitch,
    sourceProviderLabel: summary.providerLabel,
    activity: actions.activity,
    isRestoringArchive: actions.isRestoringArchive,
    isRebuildingWorktree: params.isRebuildingWorktree,
    canRebuildWorktree: summary.canRebuildWorktree,
    exitSettling: params.exitSettling,
    isSubmitting:
      actions.isSubmitting || Boolean(providerSwitch.draft?.committing),
    permissionModeUpdating: actions.isUpdatingPermissionMode,
    executionSettingsUpdating: actions.isUpdatingExecutionSettings,
    draft: session.editingQueuedSession
      ? session.editingQueuedSession.draftText
      : session.draft,
    richDraft: session.editingQueuedSession
      ? session.editingQueuedSession.draftRichDraft
      : session.richDraft,
    draftTruncated: session.draftTruncated,
    draftError: session.draftError,
    sendError: session.sendError,
    attachments: session.attachments,
    canRestoreArchived: params.canRestoreArchived,
    composerEditorRef: params.composerEditorRef,
    hasCompletedTurns: summary.hasCompletedTurns,
    compactionState: summary.compactionState,
    compactionBusy: actions.isCompacting || actions.isCancellingCompaction,
    latestTurn: turns[turns.length - 1] ?? null,
    promptHistory: params.promptHistory,
    followupQueue: params.followupQueue,
    hasPendingInteraction: pendingRequests.length > 0,
    workspaceMissing: summary.workspaceMissing,
    hasPendingRecovery: params.hasPendingRecovery,
    isConfirmingRecovery: actions.isConfirmingRecovery,
    extensionsControl: params.renderComposerExtensions?.({
      workspaceId: summary.threadWorkspaceId,
      worktreePath: summary.threadWorktreePath,
      providerInstanceId: providerSwitch.draft
        ? providerSwitch.effectiveInstanceId
        : (projectedThread.provider.instanceId ??
          projectedThread.provider.provider),
      externalMcpSupported: params.resolvedCapabilities.externalMcp,
      disabled: actions.activity.composerPlusDisabled,
    }),
    ...buildThreadComposerCallbacks(params),
  };
}
