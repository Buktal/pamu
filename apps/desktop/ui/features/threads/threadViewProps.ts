/**
 * Pure prop and capability derivation helpers for `ThreadView`.
 * Keeps `ThreadView.tsx` focused on React view composition while holding pure logic helpers under 100 lines.
 */

import type {
  ProviderCapabilities,
  Thread,
  ThreadSnapshot,
  Workspace,
} from "@pamu/contracts";
import type { RefObject } from "react";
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
import type { UseThreadDailyDriverParams } from "./submission/useThreadDailyDriver";
import type { ThreadProjectionSummary } from "./submission/useThreadProjectionState";
import type { ThreadComposerAreaProps } from "./ThreadComposerArea";
import type { useThreadActions } from "./useThreadActions";

export interface BuildThreadComposerPropsInput {
  summary: ThreadProjectionSummary;
  resolvedCapabilities: ProviderCapabilities;
  providerSwitch: ThreadProviderSwitchBinding;
  actions: ReturnType<typeof useThreadActions>;
  session: ReturnType<typeof useThreadComposerSession>;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  isRebuildingWorktree: boolean;
  rebuildWorktreeError?: string | null;
  exitSettling: boolean;
  canRestoreArchived: boolean;
  onRequestDeleteThread?: () => void;
  archivedExtraActions?: React.ReactNode;
  promptHistory: readonly string[];
  followupQueue: ThreadFollowupQueueControls;
  hasPendingRecovery: boolean;
  onRebuildWorktree: () => Promise<void>;
  onOpenProviderSettings: (instanceId: string) => void;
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

// Assembles `useThreadDailyDriver` parameters including native mid-turn steer eligibility.
export function buildThreadDailyDriverParams(params: {
  thread: Thread;
  workspace: Workspace | null;
  summary: ThreadProjectionSummary;
  actions: ReturnType<typeof useThreadActions>;
  session: ReturnType<typeof useThreadComposerSession>;
  hasPendingInteraction: boolean;
  hasPendingProviderSwitch: boolean;
  exitSettling: boolean;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
}): UseThreadDailyDriverParams {
  const {
    thread,
    workspace,
    summary,
    actions,
    session,
    hasPendingInteraction,
    hasPendingProviderSwitch,
    exitSettling,
    composerEditorRef,
  } = params;
  const canSteerActiveTurn =
    Boolean(summary.snapshot?.capabilities?.steer) &&
    actions.activity.activeTurnRunning &&
    summary.activeTurn?.kind === "standard" &&
    summary.activeTurn.status !== "stopping" &&
    summary.compactionState === "idle" &&
    !hasPendingInteraction &&
    !hasPendingProviderSwitch &&
    !summary.isArchived &&
    !exitSettling;
  return {
    threadId: thread.id,
    workspaceId: workspace?.id ?? thread.workspaceId ?? null,
    worktreePath: thread.worktreePath ?? null,
    turns: summary.turns,
    activeTurnRunning: actions.activity.activeTurnRunning,
    canInterrupt: actions.activity.canInterrupt,
    canSteerActiveTurn,
    isArchived: summary.isArchived,
    exitSettling,
    hasPendingRequests: hasPendingInteraction,
    hasPendingProviderSwitch,
    hasUnsentDraft: session.hasUnsentDraft,
    composerEditorRef,
    onCompact: actions.handleCompact,
  };
}

// Assembles the `useThreadActions` argument object from derived thread projection, switch, and session state.
export function buildThreadActionsParams(params: {
  threadId: string;
  summary: ThreadProjectionSummary;
  providerSwitch: ThreadProviderSwitchBinding;
  resolvedCapabilities: ProviderCapabilities;
  exitSettling: boolean;
  session: ReturnType<typeof useThreadComposerSession>;
  pendingRecovery: ReturnType<typeof findPendingThreadRecovery>;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  dismissRecoveryTurn: (turnId: string) => void;
  onRestoreThread?: (threadId: string) => Promise<Thread | null>;
}) {
  const { summary, providerSwitch, resolvedCapabilities, session } = params;
  const { projectedThread, pendingRequests } = summary;
  const effectiveDeletedBlock =
    summary.isInstanceDeleted && !providerSwitch.draft;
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
    activeCompactionTurn: summary.activeCompactionTurn,
    compactionState: summary.compactionState,
    isCompactionStopping: summary.isCompactionStopping,
    latestTurnId: summary.latestTurnId,
    isArchived: summary.isArchived,
    isInstanceDeleted: effectiveDeletedBlock,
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

// Assembles grouped `ThreadComposerAreaProps` slices from resolved thread projection, session, switch, and action bindings.
export function buildThreadComposerProps(
  params: BuildThreadComposerPropsInput,
): ThreadComposerAreaProps {
  const { summary, providerSwitch, actions, session } = params;
  const { projectedThread, turns, pendingRequests } = summary;
  return {
    thread: projectedThread,
    workspace: {
      path: summary.resolvedExecutionPath,
      id: summary.threadWorkspaceId,
      worktreePath: summary.threadWorktreePath,
      missing: summary.workspaceMissing,
    },
    provider: {
      label: providerSwitch.effectiveProviderLabel,
      sourceLabel: summary.providerLabel,
      capabilities: params.resolvedCapabilities,
      switchBinding: providerSwitch,
      onOpenSettings: () =>
        params.onOpenProviderSettings(providerSwitch.effectiveInstanceId),
    },
    activity: actions.activity,
    draftState: {
      draft: session.editingQueuedSession
        ? session.editingQueuedSession.draftText
        : session.draft,
      richDraft: session.editingQueuedSession
        ? session.editingQueuedSession.draftRichDraft
        : session.richDraft,
      truncated: session.draftTruncated,
      error: session.draftError,
      sendError: session.sendError,
      attachments: session.attachments,
      editorRef: params.composerEditorRef,
      promptHistory: params.promptHistory,
      onChange: (change) =>
        session.applyDraftChange(change, actions.submitGuard.onDraftChanged),
      onFlush: session.flushDraft,
      onDismissTruncated: session.dismissDraftTruncated,
      onDismissError: session.dismissDraftError,
      onDismissSendError: session.dismissSendError,
    },
    execution: {
      exitSettling: params.exitSettling,
      isSubmitting:
        actions.isSubmitting || Boolean(providerSwitch.draft?.committing),
      permissionModeUpdating: actions.isUpdatingPermissionMode,
      executionSettingsUpdating: actions.isUpdatingExecutionSettings,
      hasCompletedTurns: summary.hasCompletedTurns,
      latestTurn: turns[turns.length - 1] ?? null,
      hasPendingInteraction: pendingRequests.length > 0,
      hasPendingRecovery: params.hasPendingRecovery,
      isConfirmingRecovery: actions.isConfirmingRecovery,
      onPermissionModeChange: (mode) =>
        void actions.handleChangePermissionMode(mode),
      onExecutionSettingsChange: (next) => {
        if (!providerSwitch.handleExecutionSettingsOverride(next)) {
          void actions.handleChangeExecutionSettings(next);
        }
      },
      onInterrupt: () => void actions.handleInterrupt(),
      onSend: () =>
        void providerSwitch.runWithCommittedSwitch(actions.handleSend),
      onRetryTurn: (turnId, prompt) =>
        void actions.handleRetryTurn(turnId, prompt),
    },
    lifecycle: {
      canRestoreArchived: params.canRestoreArchived,
      isRestoringArchive: actions.isRestoringArchive,
      onRestoreArchived: () => void actions.handleRestoreArchived(),
      onRequestDeleteThread: params.onRequestDeleteThread,
      archivedExtraActions: params.archivedExtraActions,
      canRebuildWorktree: summary.canRebuildWorktree,
      isRebuildingWorktree: params.isRebuildingWorktree,
      rebuildWorktreeError: params.rebuildWorktreeError ?? null,
      onRebuildWorktree: () => void params.onRebuildWorktree(),
    },
    compaction: {
      state: summary.compactionState,
      busy:
        actions.isCompacting ||
        actions.isCancellingCompaction ||
        summary.isCompactionStopping,
      onCompact: () => void actions.handleCompact(),
      onCancel: () => void actions.handleCancelCompaction(),
      onOpenFullUsageStats: () =>
        useNavigationStore.getState().openUsageSettings(),
    },
    followupQueue: params.followupQueue,
  };
}

// Assembles `useThreadComposerSession` parameters from derived thread projection, switch, and capability state.
export function buildThreadComposerSessionParams(params: {
  threadId: string;
  summary: ThreadProjectionSummary;
  providerSwitch: ThreadProviderSwitchBinding;
  resolvedCapabilities: ProviderCapabilities;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  exitSettling: boolean;
  hasPendingInteraction: boolean;
}) {
  const { summary, providerSwitch } = params;
  return {
    threadId: params.threadId,
    providerId: providerSwitch.effectiveProviderSettings.provider,
    capabilities: params.resolvedCapabilities,
    workspacePath: summary.resolvedExecutionPath,
    workspaceId: summary.threadWorkspaceId,
    worktreePath: summary.threadWorktreePath,
    composerEditorRef: params.composerEditorRef,
    isArchived: summary.isArchived,
    effectiveDeletedBlock: summary.isInstanceDeleted && !providerSwitch.draft,
    worktreeMissing: summary.worktreeMissing,
    exitSettling: params.exitSettling,
    hasPendingRequests: params.hasPendingInteraction,
  };
}
