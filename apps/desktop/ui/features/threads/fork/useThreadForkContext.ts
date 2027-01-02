/**
 * React hook packaging turn-level fork availability evaluation, in-flight state,
 * fork execution, and parent-thread navigation for `ConversationTimeline` and `ThreadView`.
 */

import type {
  ForkThreadTarget,
  ProviderCapabilities,
  Thread,
  Turn,
  Workspace,
} from "@pamu/contracts";
import { useCallback, useMemo, useState } from "react";
import { useNavigationStore, useSettingsStore } from "@/state";
import {
  evaluateTurnForkAvailability,
  type ForkAvailability,
} from "./forkModel";
import { executeForkThread, type ForkThreadOptions } from "./forkThreadCommand";

export interface ThreadForkContext {
  isGitRepo: boolean;
  hasUncommittedChanges?: boolean;
  forkingTurnId: string | null;
  resolveTurnForkAvailability: (turn: Turn) => ForkAvailability;
  onForkAtTurn: (
    turnId: string,
    target: ForkThreadTarget,
    options?: ForkThreadOptions,
  ) => void;
  onJumpToParentThread: (
    sourceThreadId: string,
    sourceTurnId: string | null,
  ) => void;
}

export interface UseThreadForkContextParams {
  thread: Thread;
  turns: readonly Turn[];
  workspace: Workspace | null;
  liveCapabilities: ProviderCapabilities | null;
  hasActiveWork: boolean;
  hasActiveCompaction?: boolean;
  hasPendingInteraction?: boolean;
  hasUncommittedChanges?: boolean;
}

// Produces a stable `ThreadForkContext` bridging turn-tail fork controls and `ForkNoticeDivider` jumps.
export function useThreadForkContext({
  thread,
  turns,
  workspace,
  liveCapabilities,
  hasActiveWork,
  hasActiveCompaction = false,
  hasPendingInteraction = false,
  hasUncommittedChanges = false,
}: UseThreadForkContextParams): ThreadForkContext {
  const providerInstances = useSettingsStore(
    (state) => state.settings.providerInstances,
  );
  const [forkingTurnId, setForkingTurnId] = useState<string | null>(null);

  const availableInstanceIds = useMemo(
    () => new Set(Object.keys(providerInstances)),
    [providerInstances],
  );

  const resolveTurnForkAvailability = useCallback(
    (turn: Turn): ForkAvailability =>
      evaluateTurnForkAvailability({
        thread,
        turn,
        turns,
        workspace,
        liveCapabilities,
        hasActiveWork,
        hasActiveCompaction,
        hasPendingInteraction,
        availableInstanceIds,
      }),
    [
      availableInstanceIds,
      hasActiveCompaction,
      hasActiveWork,
      hasPendingInteraction,
      liveCapabilities,
      thread,
      turns,
      workspace,
    ],
  );

  const onForkAtTurn = useCallback(
    (turnId: string, target: ForkThreadTarget, options?: ForkThreadOptions) => {
      if (forkingTurnId !== null) return;
      setForkingTurnId(turnId);
      void executeForkThread({
        sourceThreadId: thread.id,
        upToTurnId: turnId,
        target,
        carryUncommittedChanges: options?.carryUncommittedChanges,
      }).finally(() => {
        setForkingTurnId((current) => (current === turnId ? null : current));
      });
    },
    [forkingTurnId, thread.id],
  );

  const onJumpToParentThread = useCallback(
    (sourceThreadId: string, sourceTurnId: string | null) => {
      useNavigationStore.getState().openThreadAtTurn({
        threadId: sourceThreadId,
        workspaceId: thread.workspaceId,
        turnId: sourceTurnId,
      });
    },
    [thread.workspaceId],
  );

  return useMemo(
    () => ({
      isGitRepo: Boolean(workspace?.isGitRepo),
      hasUncommittedChanges,
      forkingTurnId,
      resolveTurnForkAvailability,
      onForkAtTurn,
      onJumpToParentThread,
    }),
    [
      forkingTurnId,
      hasUncommittedChanges,
      onForkAtTurn,
      onJumpToParentThread,
      resolveTurnForkAvailability,
      workspace?.isGitRepo,
    ],
  );
}
