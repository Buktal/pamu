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
import { useProviderInstances } from "@/features/providers";
import { useThreadNavigationStore } from "@/state";
import {
  evaluateTurnForkAvailability,
  type ForkAvailability,
} from "./forkModel";
import { executeForkThread } from "./forkThreadCommand";

export interface ThreadForkContext {
  isGitRepo: boolean;
  forkingTurnId: string | null;
  resolveTurnForkAvailability: (turn: Turn) => ForkAvailability;
  onForkAtTurn: (turnId: string, target: ForkThreadTarget) => void;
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
  quotaReadOnly: boolean;
}

// Produces a stable `ThreadForkContext` bridging turn-tail fork controls and `ForkNoticeDivider` jumps.
export function useThreadForkContext({
  thread,
  turns,
  workspace,
  liveCapabilities,
  hasActiveWork,
  quotaReadOnly,
}: UseThreadForkContextParams): ThreadForkContext {
  const { instances } = useProviderInstances();
  const [forkingTurnId, setForkingTurnId] = useState<string | null>(null);

  const availableInstanceIds = useMemo(
    () => new Set(instances.map((entry) => entry.instance.id)),
    [instances],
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
        quotaReadOnly,
        availableInstanceIds,
      }),
    [
      availableInstanceIds,
      hasActiveWork,
      liveCapabilities,
      quotaReadOnly,
      thread,
      turns,
      workspace,
    ],
  );

  const onForkAtTurn = useCallback(
    (turnId: string, target: ForkThreadTarget) => {
      if (forkingTurnId !== null) return;
      setForkingTurnId(turnId);
      void executeForkThread({
        sourceThreadId: thread.id,
        upToTurnId: turnId,
        target,
      }).finally(() => {
        setForkingTurnId((current) => (current === turnId ? null : current));
      });
    },
    [forkingTurnId, thread.id],
  );

  const onJumpToParentThread = useCallback(
    (sourceThreadId: string, sourceTurnId: string | null) => {
      useThreadNavigationStore.getState().openThreadAtTurn({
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
      forkingTurnId,
      resolveTurnForkAvailability,
      onForkAtTurn,
      onJumpToParentThread,
    }),
    [
      forkingTurnId,
      onForkAtTurn,
      onJumpToParentThread,
      resolveTurnForkAvailability,
      workspace?.isGitRepo,
    ],
  );
}
