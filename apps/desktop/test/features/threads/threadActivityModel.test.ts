/**
 * Tabular unit tests for `deriveThreadActivity`, locking down single-source phase precedence,
 * composer modes, banner visibility, and shared submission/recovery/retry admission gates.
 */

import { describe, expect, test } from "bun:test";
import type { Turn } from "@pamu/contracts";
import {
  deriveThreadActivity,
  type ThreadActivityInput,
} from "@/features/threads/submission/threadActivityModel";

// Creates a minimal Turn fixture with a caller-specified lifecycle status.
function makeTurn(status: Turn["status"]): Turn {
  return {
    id: "turn-1",
    kind: "standard",
    ordinal: 1,
    instanceId: null,
    provider: null,
    bindingId: null,
    prompt: "hello",
    status,
    response: "",
    items: [],
    error: null,
    failure: null,
    queue: null,
    startedAt: 1_000,
    completedAt: null,
    attachments: [],
    references: [],
    permissionMode: "read_only",
  };
}

// Creates a default idle ThreadActivityInput fixture with optional field overrides.
function makeInput(
  overrides: Partial<ThreadActivityInput> = {},
): ThreadActivityInput {
  return {
    isArchived: false,
    isInstanceDeleted: false,
    activeTurn: null,
    hasPendingInteraction: false,
    hasPendingRecovery: false,
    quotaReadOnly: false,
    workspaceMissing: false,
    exitSettling: false,
    isSubmitting: false,
    isConfirmingRecovery: false,
    isInterrupting: false,
    latestTurnId: "turn-1",
    retriedFailedTurnId: null,
    hasSubmitContent: true,
    attachmentsCanSubmit: true,
    ...overrides,
  };
}

describe("deriveThreadActivity", () => {
  test("returns idle interactive state with all write gates open when ready", () => {
    const state = deriveThreadActivity(makeInput());
    expect(state.phase).toBe("idle");
    expect(state.composerMode).toBe("interactive");
    expect(state.composerEditable).toBe(true);
    expect(state.attachmentsDisabled).toBe(false);
    expect(state.canAcceptTurnSubmission).toBe(true);
    expect(state.sendDisabled).toBe(false);
    expect(state.canRetryLatestFailedTurn).toBe(true);
    expect(state.retryDisabled).toBe(false);
    expect(state.canInterrupt).toBe(false);
    expect(state.showInteractionDock).toBe(true);
    expect(state.showQueuedBanner).toBe(false);
    expect(state.showRecoveryBanner).toBe(false);
  });

  test("blocks submission symmetrically when confirming recovery, deleting instance, or already submitting", () => {
    for (const overrides of [
      { isConfirmingRecovery: true },
      { isInstanceDeleted: true },
      { isSubmitting: true },
      { quotaReadOnly: true },
      { workspaceMissing: true },
      { exitSettling: true },
      { attachmentsCanSubmit: false },
    ]) {
      const state = deriveThreadActivity(makeInput(overrides));
      expect(state.canAcceptTurnSubmission).toBe(false);
      expect(state.sendDisabled).toBe(true);
    }
  });

  test("allows sendDisabled to block blank content without blocking environmental admission", () => {
    const state = deriveThreadActivity(makeInput({ hasSubmitContent: false }));
    expect(state.canAcceptTurnSubmission).toBe(true);
    expect(state.sendDisabled).toBe(true);
  });

  test("derives streaming, queued, and stopping phases with accurate interrupt/composer gates", () => {
    const queued = deriveThreadActivity(
      makeInput({ activeTurn: makeTurn("queued") }),
    );
    expect(queued.phase).toBe("queued");
    expect(queued.showQueuedBanner).toBe(true);
    expect(queued.canInterrupt).toBe(true);
    expect(queued.canAcceptTurnSubmission).toBe(false);

    const streaming = deriveThreadActivity(
      makeInput({ activeTurn: makeTurn("running") }),
    );
    expect(streaming.phase).toBe("streaming");
    expect(streaming.activeTurnInterruptible).toBe(true);
    expect(streaming.canInterrupt).toBe(true);
    expect(streaming.attachmentsDisabled).toBe(true);

    const stopping = deriveThreadActivity(
      makeInput({ activeTurn: makeTurn("stopping") }),
    );
    expect(stopping.phase).toBe("stopping");
    expect(stopping.isStopping).toBe(true);
    expect(stopping.canInterrupt).toBe(false);
  });

  test("keeps interactive composer visible when quotaReadOnly coincides with an active running turn so Stop remains reachable", () => {
    const state = deriveThreadActivity(
      makeInput({
        quotaReadOnly: true,
        activeTurn: makeTurn("running"),
      }),
    );
    expect(state.composerMode).toBe("interactive");
    expect(state.canInterrupt).toBe(true);
    expect(state.canAcceptTurnSubmission).toBe(false);
  });

  test("enforces mode and banner precedence for archived, instance-deleted, interaction, and recovery states", () => {
    const archived = deriveThreadActivity(
      makeInput({
        isArchived: true,
        hasPendingInteraction: true,
        hasPendingRecovery: true,
        activeTurn: makeTurn("queued"),
      }),
    );
    expect(archived.phase).toBe("archived");
    expect(archived.composerMode).toBe("archived");
    expect(archived.showInteractionDock).toBe(false);
    expect(archived.showQueuedBanner).toBe(false);
    expect(archived.showRecoveryBanner).toBe(false);

    const awaiting = deriveThreadActivity(
      makeInput({ hasPendingInteraction: true, hasPendingRecovery: true }),
    );
    expect(awaiting.phase).toBe("awaiting_interaction");
    expect(awaiting.composerMode).toBe("hidden_by_interaction");
    expect(awaiting.composerEditable).toBe(false);
    expect(awaiting.showRecoveryBanner).toBe(false);
    expect(awaiting.canAcceptTurnSubmission).toBe(false);
    expect(awaiting.sendDisabled).toBe(true);
    expect(awaiting.canConfirmRecovery).toBe(false);
    expect(awaiting.canRetryLatestFailedTurn).toBe(false);
    expect(awaiting.retryDisabled).toBe(true);

    const deleted = deriveThreadActivity(
      makeInput({ isInstanceDeleted: true, hasPendingRecovery: true }),
    );
    expect(deleted.phase).toBe("instance_deleted");
    expect(deleted.composerMode).toBe("instance_deleted");
    expect(deleted.showRecoveryBanner).toBe(false);
    expect(deleted.canConfirmRecovery).toBe(false);

    const recovering = deriveThreadActivity(
      makeInput({ hasPendingRecovery: true }),
    );
    expect(recovering.phase).toBe("recovering");
    expect(recovering.showRecoveryBanner).toBe(true);
    expect(recovering.canConfirmRecovery).toBe(true);
  });

  test("latches retryDisabled once the latest failed turn has already been retried", () => {
    const latched = deriveThreadActivity(
      makeInput({ latestTurnId: "turn-9", retriedFailedTurnId: "turn-9" }),
    );
    expect(latched.canRetryLatestFailedTurn).toBe(false);
    expect(latched.retryDisabled).toBe(true);

    const advanced = deriveThreadActivity(
      makeInput({ latestTurnId: "turn-10", retriedFailedTurnId: "turn-9" }),
    );
    expect(advanced.canRetryLatestFailedTurn).toBe(true);
    expect(advanced.retryDisabled).toBe(false);
  });

  test("enters read-only worktree_missing phase and composerMode when bound managed worktree is missing", () => {
    const missing = deriveThreadActivity(
      makeInput({ worktreeMissing: true, hasPendingRecovery: true }),
    );
    expect(missing.phase).toBe("worktree_missing");
    expect(missing.composerMode).toBe("worktree_missing");
    expect(missing.composerEditable).toBe(false);
    expect(missing.attachmentsDisabled).toBe(true);
    expect(missing.canAcceptTurnSubmission).toBe(false);
    expect(missing.sendDisabled).toBe(true);
    expect(missing.retryDisabled).toBe(true);
    expect(missing.canConfirmRecovery).toBe(false);
    expect(missing.showRecoveryBanner).toBe(false);

    // Archived and quota_readonly retain higher precedence than worktree_missing.
    const archived = deriveThreadActivity(
      makeInput({ isArchived: true, worktreeMissing: true }),
    );
    expect(archived.phase).toBe("archived");
    expect(archived.composerMode).toBe("archived");
  });
});
