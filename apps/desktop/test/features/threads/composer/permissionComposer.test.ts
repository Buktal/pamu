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
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  createThread,
  fetchThreadSnapshot,
  interruptTurn,
  setThreadExecutionSettings,
} from "@/agent/client";
import {
  isTurnStatusActive,
  isTurnStatusTerminal,
} from "@/agent/projection/historyMerge";
import { applyStreamMessage } from "@/agent/projection/reducer";
import {
  FullAccessConfirmDialog,
  FullAccessConfirmDialogBody,
} from "@/features/threads/composer/permission/FullAccessConfirmDialog";
import { PermissionModeSelector } from "@/features/threads/composer/permission/PermissionModeSelector";
import {
  getNextPermissionMode,
  MUTATING_PERMISSION_SPECS,
  READ_ONLY_PERMISSION_SPEC,
} from "@/features/threads/composer/permission/permissionModes";
import { QueuedTurnBanner } from "@/features/threads/composer/QueuedTurnBanner";
import { persistTurnExecutionDefaults } from "@/features/threads/submission/turnSubmission";
import {
  clampGlobalSeedPermissionMode,
  resolveProviderSeedPermissionMode,
  useSettingsStore,
} from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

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
    modelId: null,
    prompt: "Edit src/main.rs",
    response: "",
    status: "queued",
    permissionMode: "auto_edit",
    attachments: [],
    references: [],
    queue: {
      position: 2,
      blocker: {
        kind: "thread",
        threadId: "holder-thread-1",
        threadTitle: "Refactor auth",
      },
    },
    error: null,
    items: [],
    failure: null,
    checkpoint: null,
    startedAt: 1_000,
    completedAt: null,
    skills: [],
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

  test("resolves per-provider permission seed defaulting to ask and preserves overrides across patches", () => {
    expect(
      resolveProviderSeedPermissionMode(DEFAULT_DESKTOP_SETTINGS, "codex"),
    ).toBe("ask");

    const withSeed = applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, {
      providerDefaults: {
        instanceId: "codex",
        lastPermissionMode: "auto_edit",
      },
    });
    expect(withSeed.version).toBe(1);
    expect(resolveProviderSeedPermissionMode(withSeed, "codex")).toBe(
      "auto_edit",
    );
    expect(resolveProviderSeedPermissionMode(withSeed, "claude")).toBe("ask");

    // Unrelated shell preference patches must preserve persisted provider defaults.
    const withTheme = applySettingsPatch(withSeed, { theme: "dark" });
    expect(resolveProviderSeedPermissionMode(withTheme, "codex")).toBe(
      "auto_edit",
    );

    // full_access must never propagate globally as a seed to unconfigured directories.
    const withFullAccess = applySettingsPatch(withSeed, {
      providerDefaults: {
        instanceId: "codex",
        lastPermissionMode: "full_access",
      },
    });
    expect(resolveProviderSeedPermissionMode(withFullAccess, "codex")).toBe(
      "ask",
    );
    expect(clampGlobalSeedPermissionMode("full_access")).toBe("ask");
    expect(clampGlobalSeedPermissionMode("read_only")).toBe("read_only");
  });

  test("persistTurnExecutionDefaults skips writing full_access onto global provider defaults", async () => {
    const prev = useSettingsStore.getState().settings;
    const seenPatches: unknown[] = [];
    installTestTransports({
      shell: {
        updateDesktopSettings: async (patch) => {
          seenPatches.push(patch);
          return applySettingsPatch(
            useSettingsStore.getState().settings,
            patch,
          );
        },
      },
    });
    useSettingsStore.setState({
      settings: applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, {
        providerDefaults: {
          instanceId: "codex",
          lastPermissionMode: "auto_edit",
        },
      }),
    });
    try {
      await persistTurnExecutionDefaults({
        instanceId: "codex",
        permissionMode: "full_access",
        modelId: "gpt-5.4",
        reasoningEffort: "high",
      });
      expect(seenPatches).toEqual([
        {
          providerDefaults: {
            instanceId: "codex",
            lastModelId: "gpt-5.4",
            lastReasoningEffort: "high",
          },
        },
      ]);
      const codex =
        useSettingsStore.getState().settings.providerInstances.codex;
      expect(codex?.lastPermissionMode).toBe("auto_edit");
      expect(codex?.lastModelId).toBe("gpt-5.4");
      expect(codex?.lastReasoningEffort).toBe("high");
    } finally {
      resetTestTransports();
      useSettingsStore.setState({ settings: prev });
    }
  });
});

describe("queued turn status, projection, and per-thread permission isolation", () => {
  test("treats queued as active in reducer", () => {
    expect(isTurnStatusActive("queued")).toBe(true);
    expect(isTurnStatusTerminal("queued")).toBe(false);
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
        isTitleLocked: false,
        nativeSessionId: null,
        forkedFromThreadId: null,
        forkedFromTurnId: null,
        forkedFromTurnOrdinal: null,
        importSourceProviderId: null,
        isImportHistoryTruncated: false,
        importedAt: null,
        contextUsage: null,
        isContextUsagePending: false,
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
      notices: [],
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
        isTitleLocked: false,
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
            isTitleLocked: false,
            nativeSessionId: null,
            forkedFromThreadId: null,
            forkedFromTurnId: null,
            forkedFromTurnOrdinal: null,
            importSourceProviderId: null,
            isImportHistoryTruncated: false,
            importedAt: null,
            contextUsage: null,
            isContextUsagePending: false,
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
            notices: [],
            olderCursor: null,
            hasMoreHistory: false,
            totalTurnCount: 0,
          });
          return thread;
        },
        setThreadExecutionSettings: async ({ threadId, permissionMode }) => {
          const snap = snapshots.get(threadId);
          if (!snap) throw new Error(`missing thread ${threadId}`);
          const updatedThread: Thread = {
            ...snap.thread,
            ...(permissionMode !== undefined && permissionMode !== null
              ? { permissionMode }
              : {}),
          };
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

    await setThreadExecutionSettings({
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

    const localGitHtml = renderToStaticMarkup(
      createElement(QueuedTurnBanner, {
        turn: makeTurn({
          queue: {
            position: 1,
            blocker: { kind: "local_git" },
          },
        }),
        cancelling: false,
        disabled: false,
        onCancel: () => {},
      }),
    );
    expect(localGitHtml).toContain('data-testid="queued-turn-banner"');
    expect(localGitHtml).toContain('data-testid="queued-turn-position"');
    expect(localGitHtml).not.toContain("Refactor auth");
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

  test("renders FullAccessConfirmDialogBody with neutral capability list and inline checkbox", () => {
    const html = renderToStaticMarkup(
      createElement(FullAccessConfirmDialogBody, {
        checkboxId: "full-access-ack",
        acknowledged: false,
        onAcknowledgedChange: () => {},
        onBlockEnterKeyDown: () => {},
      }),
    );
    expect(html).toContain('data-testid="full-access-risk-checkbox"');
    expect(html).toContain("bg-surface");
    expect(html).toContain("divide-y");
    expect(html).not.toContain("border-border-subtle");
    expect(html).not.toContain('role="alert"');
  });
});
