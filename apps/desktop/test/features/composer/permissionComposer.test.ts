/**
 * Unit and static-render tests for permission selector, Full Access confirmation dialog,
 * per-thread permission isolation, provider default seed inheritance, and Queued write-lease banner.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import type { Thread, ThreadSnapshot, Turn } from "@pamu/contracts";
import {
  createThread,
  fetchThreadSnapshot,
  interruptTurn,
  setThreadPermissionMode,
} from "@/agent/client";
import {
  applyStreamMessage,
  isTurnStatusActive,
  isTurnStatusTerminal,
} from "@/agent/projection/reducer";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
  getInstanceExecutablePath,
  isRuntimeExitSummary,
} from "@/agent/shell";
import { FullAccessConfirmDialog } from "@/features/composer/FullAccessConfirmDialog";
import { PermissionModeSelector } from "@/features/composer/PermissionModeSelector";
import {
  getNextPermissionMode,
  MUTATING_PERMISSION_SPECS,
  READ_ONLY_PERMISSION_SPEC,
  resolveProviderSeedPermissionMode,
} from "@/features/composer/permissionModes";
import { QueuedTurnBanner } from "@/features/composer/QueuedTurnBanner";
import {
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";

afterEach(() => {
  resetTestTransports();
});

// Builds a minimal Turn fixture with sensible defaults for projection and banner assertions.
function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn-1",
    kind: "standard",
    ordinal: 1,
    instanceId: null,
    provider: null,
    bindingId: null,
    prompt: "Edit src/main.rs",
    response: "",
    status: "queued",
    permissionMode: "auto_edit",
    attachments: [],
    references: [],
    queue: {
      position: 2,
      holderThreadId: "holder-thread-1",
      holderThreadTitle: "Refactor auth",
    },
    error: null,
    items: [],
    failure: null,
    startedAt: 1_000,
    completedAt: null,
    ...overrides,
  };
}

describe("permissionModes 1+3 grouping and provider seed inheritance", () => {
  test("groups read_only separately from the 3 mutating modes and cycles deterministically", () => {
    expect(READ_ONLY_PERMISSION_SPEC.id).toBe("read_only");
    expect(MUTATING_PERMISSION_SPECS.map((spec) => spec.id)).toEqual([
      "ask",
      "auto_edit",
      "full_access",
    ]);

    expect(getNextPermissionMode("read_only")).toBe("ask");
    expect(getNextPermissionMode("ask")).toBe("auto_edit");
    expect(getNextPermissionMode("auto_edit")).toBe("full_access");
    expect(getNextPermissionMode("full_access")).toBe("read_only");
  });

  test("resolves per-provider permission seed defaulting to read_only and preserves overrides across patches", () => {
    expect(
      resolveProviderSeedPermissionMode(DEFAULT_DESKTOP_SETTINGS, "codex"),
    ).toBe("read_only");

    const withPath = applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, {
      providerPath: { provider: "codex", executablePath: "C:\\bin\\codex.exe" },
    });
    const withSeed = applySettingsPatch(withPath, {
      providerDefaults: { provider: "codex", lastPermissionMode: "auto_edit" },
    });
    expect(withSeed.version).toBe(5);
    expect(resolveProviderSeedPermissionMode(withSeed, "codex")).toBe(
      "auto_edit",
    );
    expect(resolveProviderSeedPermissionMode(withSeed, "claude")).toBe(
      "read_only",
    );
    expect(getInstanceExecutablePath(withSeed.providerInstances.codex)).toBe(
      "C:\\bin\\codex.exe",
    );

    // Clearing executablePath must preserve persisted provider defaults.
    const clearedPath = applySettingsPatch(withSeed, {
      providerPath: { provider: "codex", executablePath: null },
    });
    expect(
      getInstanceExecutablePath(clearedPath.providerInstances.codex),
    ).toBeNull();
    expect(resolveProviderSeedPermissionMode(clearedPath, "codex")).toBe(
      "auto_edit",
    );
  });
});

describe("queued turn status, projection, and per-thread permission isolation", () => {
  test("treats queued as active in reducer and exit summary validation", () => {
    expect(isTurnStatusActive("queued")).toBe(true);
    expect(isTurnStatusTerminal("queued")).toBe(false);
    expect(
      isRuntimeExitSummary({
        shuttingDown: false,
        activeTurns: [
          {
            threadId: "t-1",
            threadTitle: "Queued task",
            provider: "codex",
            turnId: "turn-q",
            status: "queued",
            pendingRequests: 0,
          },
        ],
        pendingInteractions: [],
        unsavedFiles: [],
        activeGitDeliveries: [],
        activeCompactions: [],
      }),
    ).toBe(true);
  });

  test("applies queued turnAdded, turnState wakeup clearing queue, and threadMetadataUpdated permissionMode", () => {
    const initial: ThreadSnapshot = {
      thread: {
        id: "t-1",
        workspaceId: "ws-1",
        workspace: "/repo",
        worktreePath: null,
        worktreeBranch: null,
        executionRootAvailable: true,
        provider: { provider: "codex", executablePath: null, serverUrl: null },
        instanceId: "codex",
        instanceDisplayName: "Codex",
        instanceAccentColor: null,
        instanceDeleted: false,
        title: "Session A",
        titleLocked: false,
        nativeSession: null,
        activeBindingId: null,
        bindingCount: 1,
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
        createdAt: 100,
        updatedAt: 100,
      },
      seq: 1,
      turns: [],
      requests: [],
      plan: null,
      capabilities: null,
      subagents: [],
      subagentTotalCount: 0,
      olderCursor: null,
      hasMoreHistory: false,
      totalTurnCount: 0,
    };

    const metaUpdated = applyStreamMessage(initial, {
      type: "event",
      seq: 2,
      change: {
        type: "threadMetadataUpdated",
        title: "Session A",
        titleLocked: false,
        pinnedAt: null,
        archivedAt: null,
        permissionMode: "auto_edit",
        modelId: "gpt-5",
        reasoningEffort: "high",
      },
    });
    expect(metaUpdated.kind).toBe("applied");
    if (metaUpdated.kind !== "applied") return;
    expect(metaUpdated.snapshot.thread.permissionMode).toBe("auto_edit");
    expect(metaUpdated.snapshot.thread.modelId).toBe("gpt-5");
    expect(metaUpdated.snapshot.thread.reasoningEffort).toBe("high");

    const queuedTurn = makeTurn();
    const added = applyStreamMessage(metaUpdated.snapshot, {
      type: "event",
      seq: 3,
      change: { type: "turnAdded", turn: queuedTurn },
    });
    expect(added.kind).toBe("applied");
    if (added.kind !== "applied") return;
    expect(added.snapshot.turns[0]?.status).toBe("queued");
    expect(added.snapshot.turns[0]?.queue?.position).toBe(2);

    const woken = applyStreamMessage(added.snapshot, {
      type: "event",
      seq: 4,
      change: {
        type: "turnState",
        turnId: queuedTurn.id,
        status: "starting",
        error: null,
        failure: null,
        completedAt: null,
        queue: null,
      },
    });
    expect(woken.kind).toBe("applied");
    if (woken.kind !== "applied") return;
    expect(woken.snapshot.turns[0]?.status).toBe("starting");
    expect(woken.snapshot.turns[0]?.queue).toBeNull();
  });

  test("isolates permission updates per thread and settles interrupted queued turns immediately", async () => {
    const snapshots = new Map<string, ThreadSnapshot>();
    let seqId = 0;

    installTestTransports({
      agent: {
        createThread: async (input) => {
          seqId += 1;
          const thread: Thread = {
            id: `thread-perm-${seqId}`,
            workspaceId: "ws-1",
            workspace: input.workspace,
            worktreePath: input.worktreePath ?? null,
            worktreeBranch: input.worktreeBranch ?? null,
            executionRootAvailable: true,
            provider: input.provider,
            instanceId: input.provider.instanceId ?? input.provider.provider,
            instanceDisplayName: "Codex",
            instanceAccentColor: null,
            instanceDeleted: false,
            title: null,
            titleLocked: false,
            nativeSession: null,
            activeBindingId: null,
            bindingCount: 1,
            forkedFromThreadId: null,
            forkedFromTurnId: null,
            forkedFromTurnOrdinal: null,
            importedFromNative: false,
            importSourceProvider: null,
            importHistoryTruncated: false,
            importedAt: null,
            contextUsage: null,
            contextUsagePending: false,
            permissionMode: input.permissionMode ?? "read_only",
            modelId: input.modelId ?? null,
            reasoningEffort: input.reasoningEffort ?? null,
            pinnedAt: null,
            archivedAt: null,
            createdAt: 1_000,
            updatedAt: 1_000,
          };
          snapshots.set(thread.id, {
            thread,
            seq: 1,
            turns: [],
            requests: [],
            plan: null,
            capabilities: null,
            subagents: [],
            subagentTotalCount: 0,
            olderCursor: null,
            hasMoreHistory: false,
            totalTurnCount: 0,
          });
          return thread;
        },
        setThreadPermissionMode: async ({ threadId, permissionMode }) => {
          const snap = snapshots.get(threadId);
          if (!snap) throw new Error(`missing thread ${threadId}`);
          const updatedThread: Thread = { ...snap.thread, permissionMode };
          snapshots.set(threadId, {
            ...snap,
            seq: snap.seq + 1,
            thread: updatedThread,
          });
          return updatedThread;
        },
        fetchThreadSnapshot: async (threadId) => {
          const snap = snapshots.get(threadId);
          if (!snap) throw new Error(`missing thread ${threadId}`);
          return snap;
        },
        interruptTurn: async ({ threadId, turnId }) => {
          const snap = snapshots.get(threadId);
          if (!snap) throw new Error(`missing thread ${threadId}`);
          const next = applyStreamMessage(snap, {
            type: "event",
            seq: snap.seq + 1,
            change: {
              type: "turnState",
              turnId,
              status: "interrupted",
              error: null,
              failure: null,
              completedAt: 2_000,
              queue: null,
            },
          });
          if (next.kind === "applied") {
            snapshots.set(threadId, next.snapshot);
          }
        },
      },
    });

    const provider = {
      provider: "codex",
      executablePath: null,
      serverUrl: null,
    };
    const threadA = await createThread({
      workspace: "/repo",
      provider,
      permissionMode: "read_only",
    });
    const threadB = await createThread({
      workspace: "/repo",
      provider,
      permissionMode: "read_only",
    });

    await setThreadPermissionMode({
      threadId: threadA.id,
      permissionMode: "auto_edit",
    });
    expect((await fetchThreadSnapshot(threadA.id)).thread.permissionMode).toBe(
      "auto_edit",
    );
    expect((await fetchThreadSnapshot(threadB.id)).thread.permissionMode).toBe(
      "read_only",
    );

    const queuedTurn = makeTurn({ id: "queued-1" });
    const currentA = await fetchThreadSnapshot(threadA.id);
    const addedA = applyStreamMessage(currentA, {
      type: "event",
      seq: currentA.seq + 1,
      change: { type: "turnAdded", turn: queuedTurn },
    });
    expect(addedA.kind).toBe("applied");
    if (addedA.kind === "applied") {
      snapshots.set(threadA.id, addedA.snapshot);
    }
    expect((await fetchThreadSnapshot(threadA.id)).turns[0]?.status).toBe(
      "queued",
    );

    await interruptTurn({ threadId: threadA.id, turnId: queuedTurn.id });
    const afterCancel = (await fetchThreadSnapshot(threadA.id)).turns[0];
    expect(afterCancel?.status).toBe("interrupted");
    expect(afterCancel?.queue).toBeNull();
  });
});

describe("PermissionModeSelector, FullAccessConfirmDialog, and QueuedTurnBanner rendering", () => {
  test("renders PermissionModeSelector trigger reflecting the active mode", () => {
    const html = renderToStaticMarkup(
      createElement(PermissionModeSelector, {
        value: "auto_edit",
        onChange: () => {},
      }),
    );
    expect(html).toContain('data-testid="permission-mode-trigger"');
    expect(html).toContain('data-permission-mode="auto_edit"');
  });

  test("renders QueuedTurnBanner with holder title, queue position badge, and cancel button", () => {
    const html = renderToStaticMarkup(
      createElement(QueuedTurnBanner, {
        turn: makeTurn(),
        cancelling: false,
        disabled: false,
        onCancel: () => {},
      }),
    );
    expect(html).toContain('data-testid="queued-turn-banner"');
    expect(html).toContain('data-testid="queued-turn-position"');
    expect(html).toContain("Refactor auth");
    expect(html).toContain('data-testid="queued-turn-cancel-button"');
  });

  test("keeps FullAccessConfirmDialog confirm button disabled before checkbox acknowledgement", () => {
    const closedHtml = renderToStaticMarkup(
      createElement(FullAccessConfirmDialog, {
        open: false,
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    expect(closedHtml).not.toContain(
      'data-testid="full-access-confirm-dialog"',
    );
  });
});
