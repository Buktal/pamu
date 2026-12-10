/**
 * Unit tests for exit confirmation validation, lifecycle store bounds, and restart recovery logic.
 */
import { describe, expect, test } from "bun:test";
import type { ReconciledTurn, ThreadSnapshot, Turn } from "@pamu/contracts";
import { isRuntimeExitSummary } from "@/agent/shell";
import {
  MAX_DISMISSED_RECOVERY_IDS,
  useLifecycleStore,
} from "@/features/shell/lifecycle/lifecycleStore";
import {
  findPendingThreadRecovery,
  INTERRUPTED_BY_EXIT_REASON,
  INTERRUPTED_BY_RESTART_REASON,
  INTERRUPTED_UNSTARTED_BY_EXIT_REASON,
  INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
  interruptedReasonKey,
  RESTART_CONTINUATION_PROMPT,
} from "@/features/threads/submission/recoveryModel";

// Builds a Turn fixture with baseline defaults for recovery tests.
function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn-1",
    kind: "standard",
    ordinal: 1,
    instanceId: null,
    provider: null,
    prompt: "Inspect the logs",
    response: "Checking logs...",
    status: "interrupted",
    permissionMode: "read_only",
    attachments: [],
    references: [],
    queue: null,
    error: INTERRUPTED_BY_RESTART_REASON,
    items: [],
    failure: null,
    startedAt: 1000,
    completedAt: 1100,
    ...overrides,
  };
}

// Builds a deterministic ThreadSnapshot fixture for recovery banner tests.
function makeSnapshot(overrides: Partial<ThreadSnapshot> = {}): ThreadSnapshot {
  return {
    thread: {
      id: "thread-1",
      workspaceId: "ws-1",
      workspace: "/tmp/repo",
      worktreePath: null,
      worktreeBranch: null,
      executionRootAvailable: true,
      provider: { provider: "claude", executablePath: null, serverUrl: null },
      instanceId: "claude",
      instanceDisplayName: "Claude Code",
      instanceAccentColor: "orange",
      instanceDeleted: false,
      title: "Fix bug",
      titleLocked: false,
      nativeSession: "native-session-1",
      forkedFromThreadId: null,
      forkedFromTurnId: null,
      forkedFromTurnOrdinal: null,
      importedFromNative: false,
      importSourceProvider: null,
      importHistoryTruncated: false,
      importedAt: null,
      contextUsage: null,
      contextUsagePending: false,
      permissionMode: "read_only",
      modelId: null,
      reasoningEffort: null,
      pinnedAt: null,
      archivedAt: null,
      createdAt: 1000,
      updatedAt: 1000,
    },
    seq: 2,
    turns: [makeTurn()],
    requests: [],
    plan: null,
    capabilities: null,
    olderCursor: null,
    hasMoreHistory: false,
    totalTurnCount: 1,
    ...overrides,
  };
}

describe("findPendingThreadRecovery", () => {
  test("returns safe continuation prompt for running turn reconciled on restart", () => {
    const reconciled: ReconciledTurn[] = [
      {
        threadId: "thread-1",
        turnId: "turn-1",
        previousStatus: "running",
        hasNativeSession: true,
      },
    ];
    const model = findPendingThreadRecovery({
      snapshot: makeSnapshot(),
      reconciledTurns: reconciled,
      dismissedTurnIds: {},
    });
    expect(model).not.toBeNull();
    expect(model?.wasNeverStarted).toBe(false);
    expect(model?.hasNativeSession).toBe(true);
    expect(model?.resumePrompt).toBe(RESTART_CONTINUATION_PROMPT);
  });

  test("returns original prompt when turn was interrupted before provider accepted it", () => {
    const snapshot = makeSnapshot({
      thread: {
        id: "thread-1",
        workspaceId: "ws-1",
        workspace: "/tmp/repo",
        worktreePath: null,
        worktreeBranch: null,
        executionRootAvailable: true,
        provider: { provider: "claude", executablePath: null, serverUrl: null },
        instanceId: "claude",
        instanceDisplayName: "Claude Code",
        instanceAccentColor: "orange",
        instanceDeleted: false,
        title: "Fix bug",
        titleLocked: false,
        nativeSession: null,
        forkedFromThreadId: null,
        forkedFromTurnId: null,
        forkedFromTurnOrdinal: null,
        importedFromNative: false,
        importSourceProvider: null,
        importHistoryTruncated: false,
        importedAt: null,
        contextUsage: null,
        contextUsagePending: false,
        permissionMode: "read_only",
        modelId: null,
        reasoningEffort: null,
        pinnedAt: null,
        archivedAt: null,
        createdAt: 1000,
        updatedAt: 1000,
      },
      turns: [
        makeTurn({
          id: "turn-1",
          prompt: "Original user task",
          response: "",
          status: "interrupted",
          error: INTERRUPTED_BY_RESTART_REASON,
        }),
      ],
    });
    const reconciled: ReconciledTurn[] = [
      {
        threadId: "thread-1",
        turnId: "turn-1",
        previousStatus: "starting",
        hasNativeSession: false,
      },
    ];
    const model = findPendingThreadRecovery({
      snapshot,
      reconciledTurns: reconciled,
      dismissedTurnIds: {},
    });
    expect(model?.wasNeverStarted).toBe(true);
    expect(model?.hasNativeSession).toBe(false);
    expect(model?.resumePrompt).toBe("Original user task");
  });

  test("treats turn 2+ interrupted in starting during explicit exit as unstarted even with bound native session", () => {
    const snapshot = makeSnapshot({
      turns: [
        makeTurn({
          id: "turn-1",
          prompt: "first",
          response: "done",
          status: "completed",
          error: null,
        }),
        makeTurn({
          id: "turn-2",
          prompt: "Second turn never accepted",
          response: "",
          status: "interrupted",
          error: INTERRUPTED_UNSTARTED_BY_EXIT_REASON,
        }),
      ],
    });
    const model = findPendingThreadRecovery({
      snapshot,
      reconciledTurns: [],
      dismissedTurnIds: {},
    });
    expect(model?.wasNeverStarted).toBe(true);
    expect(model?.hasNativeSession).toBe(true);
    expect(model?.resumePrompt).toBe("Second turn never accepted");
    expect(interruptedReasonKey(INTERRUPTED_BY_RESTART_REASON)).toBe(
      "recovery.interruptedByRestartNotice",
    );
    expect(interruptedReasonKey(INTERRUPTED_UNSTARTED_BY_RESTART_REASON)).toBe(
      "recovery.interruptedUnstartedByRestartNotice",
    );
    expect(interruptedReasonKey(INTERRUPTED_BY_EXIT_REASON)).toBe(
      "recovery.interruptedByExitNotice",
    );
    expect(interruptedReasonKey(INTERRUPTED_UNSTARTED_BY_EXIT_REASON)).toBe(
      "recovery.interruptedUnstartedByExitNotice",
    );
  });

  test("ignores manual user stop and already dismissed recovery turns", () => {
    const manualStop = makeSnapshot({
      turns: [
        makeTurn({
          id: "turn-1",
          prompt: "hello",
          response: "partial",
          status: "interrupted",
          error: null,
        }),
      ],
    });
    expect(
      findPendingThreadRecovery({
        snapshot: manualStop,
        reconciledTurns: [],
        dismissedTurnIds: {},
      }),
    ).toBeNull();

    const exitStopped = makeSnapshot({
      turns: [
        makeTurn({
          id: "turn-1",
          prompt: "hello",
          response: "partial",
          status: "interrupted",
          error: INTERRUPTED_BY_EXIT_REASON,
        }),
      ],
    });
    expect(
      findPendingThreadRecovery({
        snapshot: exitStopped,
        reconciledTurns: [],
        dismissedTurnIds: { "turn-1": true },
      }),
    ).toBeNull();
  });

  test("clears recovery banner once a follow-up turn exists or is active", () => {
    const withFollowup = makeSnapshot({
      turns: [
        makeTurn({
          id: "turn-1",
          prompt: "first",
          response: "partial",
          status: "interrupted",
          error: INTERRUPTED_BY_RESTART_REASON,
        }),
        makeTurn({
          id: "turn-2",
          prompt: "continue",
          response: "done",
          status: "completed",
          error: null,
        }),
      ],
    });
    expect(
      findPendingThreadRecovery({
        snapshot: withFollowup,
        reconciledTurns: [
          {
            threadId: "thread-1",
            turnId: "turn-1",
            previousStatus: "running",
            hasNativeSession: true,
          },
        ],
        dismissedTurnIds: {},
      }),
    ).toBeNull();
  });
});

describe("isRuntimeExitSummary", () => {
  test("validates structured host exit payloads and rejects malformed input", () => {
    expect(
      isRuntimeExitSummary({
        shuttingDown: false,
        activeTurns: [
          {
            threadId: "t1",
            threadTitle: "Task",
            provider: "claude",
            turnId: "turn-1",
            status: "running",
            pendingRequests: 1,
          },
        ],
        pendingInteractions: [
          {
            threadId: "t1",
            threadTitle: null,
            turnId: "turn-1",
            requestId: "req-1",
            kind: "approval",
            summary: "Run git status",
          },
        ],
        activeGitDeliveries: [],
        activeCompactions: [],

        activeWorktreeCreations: [],
        activeCheckpointRestores: [],
        activeTerminals: [],
        activeLocalGitWrites: [],
        activeMcpToolCalls: [],
        activeInstallerTasks: [],
        activeMcpServers: 0,
      }),
    ).toBe(true);
    // Missing required `activeGitDeliveries` array must be rejected.
    expect(
      isRuntimeExitSummary({
        shuttingDown: false,
        activeTurns: [],
        pendingInteractions: [],
        activeCompactions: [],

        activeWorktreeCreations: [],
        activeCheckpointRestores: [],
        activeTerminals: [],
        activeLocalGitWrites: [],
        activeMcpToolCalls: [],
        activeInstallerTasks: [],
        activeMcpServers: 0,
      }),
    ).toBe(false);
    expect(isRuntimeExitSummary(null)).toBe(false);
    expect(isRuntimeExitSummary({ shuttingDown: "no" })).toBe(false);
    expect(
      isRuntimeExitSummary({
        shuttingDown: false,
        activeTurns: [
          {
            threadId: "t1",
            threadTitle: null,
            provider: "claude",
            turnId: "turn-1",
            status: "bogus",
            pendingRequests: 0,
          },
        ],
        pendingInteractions: [],
        activeCompactions: [],

        activeWorktreeCreations: [],
        activeCheckpointRestores: [],
        activeGitDeliveries: [],
        activeTerminals: [],
        activeLocalGitWrites: [],
        activeMcpToolCalls: [],
        activeInstallerTasks: [],
        activeMcpServers: 0,
      }),
    ).toBe(false);
    expect(
      isRuntimeExitSummary({
        shuttingDown: false,
        activeTurns: [],
        pendingInteractions: [
          {
            threadId: "t1",
            threadTitle: null,
            turnId: "turn-1",
            requestId: "req-1",
            kind: "unknown",
            summary: "Bad kind",
          },
        ],
        activeCompactions: [],

        activeWorktreeCreations: [],
        activeCheckpointRestores: [],
        activeGitDeliveries: [],
        activeTerminals: [],
        activeLocalGitWrites: [],
        activeMcpToolCalls: [],
        activeInstallerTasks: [],
        activeMcpServers: 0,
      }),
    ).toBe(false);
    expect(
      isRuntimeExitSummary({
        shuttingDown: false,
        activeTurns: [],
        pendingInteractions: [],
        activeCompactions: [],

        activeWorktreeCreations: [],
        activeCheckpointRestores: [],
        activeGitDeliveries: [],
        activeTerminals: [{ terminalId: "terminal-1" }],
        activeLocalGitWrites: [],
        activeMcpToolCalls: [],
        activeInstallerTasks: [],
        activeMcpServers: 0,
      }),
    ).toBe(false);
  });
});

describe("useLifecycleStore bounds", () => {
  test("does not open an empty confirmation dialog when settling an idle exit", () => {
    useLifecycleStore.setState({
      exitPrompt: null,
      exitSettling: false,
    });
    useLifecycleStore.getState().markExitSettling();
    const state = useLifecycleStore.getState();
    expect(state.exitSettling).toBe(true);
    expect(state.exitPrompt).toBeNull();
  });
  test("enforces MAX_DISMISSED_RECOVERY_IDS cap with FIFO eviction on overflow", () => {
    useLifecycleStore.setState({
      dismissedRecoveryOrder: [],
      dismissedRecoveryTurnIds: {},
      exitPrompt: null,
      exitSettling: false,
    });
    const store = useLifecycleStore.getState();
    for (let i = 0; i < MAX_DISMISSED_RECOVERY_IDS; i += 1) {
      store.dismissRecoveryTurn(`turn-${i}`);
    }
    expect(useLifecycleStore.getState().dismissedRecoveryOrder.length).toBe(
      MAX_DISMISSED_RECOVERY_IDS,
    );

    store.dismissRecoveryTurn("turn-overflow");
    const after = useLifecycleStore.getState();
    expect(after.dismissedRecoveryOrder.length).toBe(
      MAX_DISMISSED_RECOVERY_IDS,
    );
    expect(after.dismissedRecoveryTurnIds["turn-0"]).toBeUndefined();
    expect(after.dismissedRecoveryTurnIds["turn-overflow"]).toBe(true);
  });
});
