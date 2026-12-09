/**
 * Pure capability and state availability models for whole-thread (sidebar) and turn-level
 * (assistant message tail) native session forking. Enforces honest provider capability gates,
 * historical binding instance checks, active-turn isolation, and storage quota constraints.
 */

import type {
  ProviderCapabilities,
  Thread,
  Turn,
  Workspace,
} from "@pamu/contracts";
import { getDefaultDriverCapabilities } from "@/features/providers";
import type { TranslationKey } from "@/i18n";

export interface ForkAvailability {
  allowed: boolean;
  disabledReasonKey: TranslationKey | null;
  requiresTurnFork: boolean;
}

export interface SidebarForkAvailabilityInput {
  thread: Thread;
  workspace: Workspace | null;
  liveCapabilities?: ProviderCapabilities | null;
  quotaReadOnly: boolean;
  availableInstanceIds?: ReadonlySet<string>;
}

export interface TurnForkAvailabilityInput {
  thread: Thread;
  turn: Turn;
  turns: readonly Turn[];
  workspace: Workspace | null;
  liveCapabilities?: ProviderCapabilities | null;
  hasActiveWork: boolean;
  quotaReadOnly: boolean;
  availableInstanceIds?: ReadonlySet<string>;
}

// Resolves effective capabilities for a target provider, preferring live negotiated capabilities when aligned.
function resolveCapabilitiesForProvider(
  providerId: string,
  threadProviderId: string,
  liveCapabilities: ProviderCapabilities | null | undefined,
): { capabilities: ProviderCapabilities; isLive: boolean } {
  if (liveCapabilities && providerId === threadProviderId) {
    return { capabilities: liveCapabilities, isLive: true };
  }
  return {
    capabilities: getDefaultDriverCapabilities(providerId),
    isLive: false,
  };
}

// Returns whether a target standard turn sits strictly before a later completed standard turn in the same binding segment.
export function isEarlierTurnInBinding(
  turns: readonly Turn[],
  targetTurn: Turn,
): boolean {
  const targetBindingKey =
    targetTurn.bindingId ??
    `instance:${targetTurn.instanceId ?? ""}:${targetTurn.provider ?? ""}`;
  let seenTarget = false;
  for (const turn of turns) {
    if (turn.id === targetTurn.id) {
      seenTarget = true;
      continue;
    }
    if (!seenTarget) continue;
    if (
      turn.kind === "compaction" ||
      (turn.status !== "completed" &&
        turn.status !== "failed" &&
        turn.status !== "interrupted")
    ) {
      continue;
    }
    const candidateKey =
      turn.bindingId ??
      `instance:${turn.instanceId ?? ""}:${turn.provider ?? ""}`;
    if (candidateKey === targetBindingKey) {
      return true;
    }
  }
  return false;
}

// Builds a concise ForkAvailability object for one availability check outcome.
function forkResult(
  allowed: boolean,
  disabledReasonKey: TranslationKey | null,
  requiresTurnFork: boolean,
): ForkAvailability {
  return { allowed, disabledReasonKey, requiresTurnFork };
}

// Evaluates shared thread/workspace/quota preconditions common to sidebar and turn-level fork actions.
function evaluateCommonForkPreconditions(
  thread: Thread,
  workspace: Workspace | null,
  quotaReadOnly: boolean,
  requiresTurnFork: boolean,
): ForkAvailability | null {
  if (thread.archivedAt !== null) {
    return forkResult(false, "thread.forkDisabledArchived", requiresTurnFork);
  }
  if (workspace !== null && !workspace.available) {
    return forkResult(
      false,
      "thread.forkDisabledWorkspaceMissing",
      requiresTurnFork,
    );
  }
  if (quotaReadOnly) {
    return forkResult(
      false,
      "thread.forkDisabledQuotaReadOnly",
      requiresTurnFork,
    );
  }
  return null;
}

// Evaluates provider capability support for whole-session or earlier-turn forking.
function evaluateForkCapabilities(
  providerId: string,
  threadProviderId: string,
  liveCapabilities: ProviderCapabilities | null | undefined,
  requiresTurnFork: boolean,
): ForkAvailability {
  const { capabilities, isLive } = resolveCapabilitiesForProvider(
    providerId,
    threadProviderId,
    liveCapabilities,
  );
  if (requiresTurnFork) {
    if (!capabilities.forkAtTurn) {
      return forkResult(
        false,
        capabilities.forkSession
          ? "thread.forkDisabledAtTurnUnsupported"
          : "thread.forkDisabledUnsupported",
        true,
      );
    }
    return forkResult(true, null, true);
  }
  const dynamicProbeAllowed = !isLive && capabilities.dynamicCapabilities;
  if (!capabilities.forkSession && !dynamicProbeAllowed) {
    return forkResult(false, "thread.forkDisabledUnsupported", false);
  }
  return forkResult(true, null, false);
}

// Evaluates whether a sidebar thread row can trigger a whole-thread native session fork right now.
export function evaluateSidebarThreadForkAvailability({
  thread,
  workspace,
  liveCapabilities,
  quotaReadOnly,
  availableInstanceIds,
}: SidebarForkAvailabilityInput): ForkAvailability {
  const blocked = evaluateCommonForkPreconditions(
    thread,
    workspace,
    quotaReadOnly,
    false,
  );
  if (blocked) return blocked;

  const activeInstanceMissing =
    thread.instanceDeleted ||
    (availableInstanceIds !== undefined &&
      thread.instanceId !== null &&
      !availableInstanceIds.has(thread.instanceId));
  if (activeInstanceMissing) {
    return forkResult(false, "thread.forkDisabledInstanceDeleted", false);
  }
  if (!thread.nativeSession) {
    return forkResult(false, "thread.forkDisabledNoNativeSession", false);
  }

  return evaluateForkCapabilities(
    thread.provider.provider,
    thread.provider.provider,
    liveCapabilities,
    false,
  );
}

// Evaluates whether a completed standard assistant turn can trigger "Fork from here" in the timeline.
export function evaluateTurnForkAvailability({
  thread,
  turn,
  turns,
  workspace,
  liveCapabilities,
  hasActiveWork,
  quotaReadOnly,
  availableInstanceIds,
}: TurnForkAvailabilityInput): ForkAvailability {
  const requiresTurnFork = isEarlierTurnInBinding(turns, turn);
  const blocked = evaluateCommonForkPreconditions(
    thread,
    workspace,
    quotaReadOnly,
    requiresTurnFork,
  );
  if (blocked) return blocked;

  if (hasActiveWork) {
    return forkResult(false, "thread.forkDisabledActiveTurn", requiresTurnFork);
  }

  const turnInstanceId = turn.instanceId ?? thread.instanceId;
  const isTurnInstanceDeleted =
    (turnInstanceId !== null &&
      availableInstanceIds !== undefined &&
      !availableInstanceIds.has(turnInstanceId)) ||
    (turnInstanceId === thread.instanceId && thread.instanceDeleted);
  if (isTurnInstanceDeleted) {
    return forkResult(
      false,
      "thread.forkDisabledInstanceDeleted",
      requiresTurnFork,
    );
  }

  if (turn.bindingId === null && !thread.nativeSession) {
    return forkResult(
      false,
      "thread.forkDisabledNoNativeSession",
      requiresTurnFork,
    );
  }

  return evaluateForkCapabilities(
    turn.provider ?? thread.provider.provider,
    thread.provider.provider,
    liveCapabilities,
    requiresTurnFork,
  );
}
