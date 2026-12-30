/**
 * Acceptance tests for automatic sticky workspace execution presets:
 * `resolveWorkspaceQuickThreadOptions` with `workspaceReasoningEfforts`, serialized FIFO
 * persistence with optimistic rollback, cross-workspace reconciliation cache, and sidebar markup
 * without the retired WorkspaceDefaultsDialog trigger.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  type CommandFailureEnvelope,
  type DesktopSettings,
  MAX_WORKSPACE_REASONING_EFFORT_ENTRIES,
  type Workspace,
} from "@pamu/contracts";
import { Mutex } from "es-toolkit";
import { renderToStaticMarkup } from "react-dom/server";
import { createToastCapture } from "#test/support/toastCapture";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  createPersistedWorkspaceDefaultsCache,
  reconcilePersistedWorkspaceDefaults,
} from "@/features/shell/home/useHomeExecutionPresets";
import { WorkspaceSidebarGroup } from "@/features/shell/sidebar/WorkspaceSidebarGroup";
import { PermissionModeSelector } from "@/features/threads/composer/permission/PermissionModeSelector";
import {
  orderProviderInstances,
  resolveInstanceSwitcherLabel,
} from "@/lib/providerDescriptors";
import {
  createBoundedOverrideMap,
  createBoundedRollbackSequencer,
  MAX_ROLLBACK_SEQUENCE_KEYS,
  MAX_TRACKED_PERSISTED_WORKSPACES,
  MAX_WORKSPACE_PRESET_MUTEXES,
  persistWorkspaceDefaultsSerialized,
  pruneBoundedOverrides,
  resolveWorkspaceExecutionPreset,
  setBoundedOverrideEntry,
  useNavigationStore,
} from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-defaults-1",
    name: "pamu-demo",
    path: "D:/Work/pamu-demo",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1735689600,
    defaultInstanceId: "codex-main",
    defaultModelId: "gpt-5.4",
    defaultPermissionMode: "auto_edit",
    autoRunWorktreeSetup: false,
    ...overrides,
  };
}

describe("Sticky workspace execution presets and sidebar UI", () => {
  afterEach(() => {
    resetTestTransports();
  });

  test("renders WorkspaceSidebarGroup cleanly without a workspace-defaults dialog trigger", () => {
    const workspace = makeWorkspace();
    const sidebarHtml = renderToStaticMarkup(
      <TooltipProvider>
        <WorkspaceSidebarGroup
          workspace={workspace}
          threads={[]}
          activeThreadId={null}
          isSelectedWorkspace={false}
          isCollapsed={false}
          locale="en-US"
          hostActionsAvailable={true}
          onToggleCollapse={() => {}}
          onSelectThread={() => {}}
          onQuickNewThread={() => {}}
          onRelocate={() => {}}
          onRequestRemove={() => {}}
          onRenameThread={async () => true}
          onTogglePinThread={async () => {}}
          onArchiveThread={async () => {}}
          onRequestDeleteThread={() => {}}
        />
      </TooltipProvider>,
    );
    expect(sidebarHtml).toContain('data-testid="workspace-more-actions"');
    expect(sidebarHtml).toContain('data-workspace-group-id="ws-defaults-1"');
    expect(sidebarHtml).toContain('data-workspace-drag-handle="ws-defaults-1"');
    expect(sidebarHtml).not.toContain("workspace-defaults");

    const dropHtml = renderToStaticMarkup(
      <TooltipProvider>
        <WorkspaceSidebarGroup
          workspace={workspace}
          threads={[]}
          activeThreadId={null}
          isSelectedWorkspace={false}
          isCollapsed={false}
          locale="en-US"
          hostActionsAvailable={true}
          canMoveUp={true}
          canMoveDown={true}
          onMoveUp={() => {}}
          onMoveDown={() => {}}
          isDragging={true}
          dropPosition="before"
          onToggleCollapse={() => {}}
          onSelectThread={() => {}}
          onQuickNewThread={() => {}}
          onRelocate={() => {}}
          onRequestRemove={() => {}}
          onRenameThread={async () => true}
          onTogglePinThread={async () => {}}
          onArchiveThread={async () => {}}
          onRequestDeleteThread={() => {}}
        />
      </TooltipProvider>,
    );
    expect(dropHtml).toContain('data-testid="workspace-drop-indicator"');
    expect(dropHtml).toContain('data-drop-position="before"');
  });

  test("renders unset PermissionModeSelector cleanly and resolves sticky reasoning effort + defaults safely", () => {
    const unsetHtml = renderToStaticMarkup(
      <TooltipProvider>
        <PermissionModeSelector
          value={null}
          placeholderLabel="Follow global default"
          shortcutEnabled={false}
          onChange={() => {}}
        />
      </TooltipProvider>,
    );
    expect(unsetHtml).toContain('data-permission-mode=""');
    expect(unsetHtml).toContain("Follow global default");

    const enabledIds = new Set(["codex-main", "claude-alt"]);
    const ws = makeWorkspace({
      defaultInstanceId: "claude-alt",
      defaultModelId: "claude-sonnet-4",
      defaultPermissionMode: "ask",
    });
    const settings = {
      workspaceReasoningEfforts: {
        "ws-defaults-1:claude-alt": "high",
      },
      providerInstances: [
        {
          id: "claude-alt",
          lastModelId: "fallback-model",
          lastReasoningEffort: "low",
          lastPermissionMode: "read_only",
        },
      ],
    } as unknown as DesktopSettings;

    expect(
      resolveWorkspaceExecutionPreset({
        workspace: ws,
        fallbackInstanceId: "codex-main",
        enabledInstanceIds: enabledIds,
        settings,
      }),
    ).toEqual({
      instanceId: "claude-alt",
      modelId: "claude-sonnet-4",
      reasoningEffort: "high",
      permissionMode: "ask",
    });

    // Disabled/missing preferred instance must fall back without leaking cross-provider modelId.
    const disabledWs = makeWorkspace({
      defaultInstanceId: "removed-provider",
      defaultModelId: "removed-model",
      defaultPermissionMode: "full_access",
    });
    expect(
      resolveWorkspaceExecutionPreset({
        workspace: disabledWs,
        fallbackInstanceId: "codex-main",
        enabledInstanceIds: enabledIds,
      }),
    ).toEqual({
      instanceId: "codex-main",
      modelId: null,
      reasoningEffort: null,
      permissionMode: "full_access",
    });

    // BoundedOverrideMap keeps entries and access order in lockstep across pruning and LRU eviction.
    let overrides = createBoundedOverrideMap<string>();
    overrides = setBoundedOverrideEntry(overrides, "ws-1:codex", "gpt-5");
    overrides = setBoundedOverrideEntry(overrides, "ws-2:codex", "gpt-5.4");
    overrides = pruneBoundedOverrides(overrides, (key) =>
      key.startsWith("ws-1:"),
    );
    expect(overrides).toEqual({
      entries: { "ws-2:codex": "gpt-5.4" },
      order: ["ws-2:codex"],
    });

    let bounded = createBoundedOverrideMap<number>();
    for (let i = 0; i < MAX_TRACKED_PERSISTED_WORKSPACES; i += 1) {
      bounded = setBoundedOverrideEntry(bounded, `k-${i}`, i);
    }
    expect(Object.keys(bounded.entries)).toHaveLength(
      MAX_TRACKED_PERSISTED_WORKSPACES,
    );
    expect(bounded.order).toHaveLength(MAX_TRACKED_PERSISTED_WORKSPACES);
    // Re-touch k-0 so k-1 becomes the least-recently-used eviction victim on overflow.
    bounded = setBoundedOverrideEntry(bounded, "k-0", 999);
    bounded = setBoundedOverrideEntry(bounded, "k-overflow", 1000);
    expect(Object.keys(bounded.entries)).toHaveLength(
      MAX_TRACKED_PERSISTED_WORKSPACES,
    );
    expect(bounded.entries["k-0"]).toBe(999);
    expect(bounded.entries["k-1"]).toBeUndefined();
    expect(bounded.order.includes("k-1")).toBe(false);
    expect(bounded.entries["k-overflow"]).toBe(1000);

    // Rollback sequencer keeps exact capacity and evicts oldest scope key without reusing sequence IDs.
    const sequencer = createBoundedRollbackSequencer();
    const firstSeq = sequencer.next("seq-0");
    for (let i = 1; i < MAX_ROLLBACK_SEQUENCE_KEYS; i += 1) {
      sequencer.next(`seq-${i}`);
    }
    expect(sequencer.isCurrent("seq-0", firstSeq)).toBe(true);
    const overflowSeq = sequencer.next("seq-overflow");
    expect(sequencer.isCurrent("seq-0", firstSeq)).toBe(false);
    expect(sequencer.isCurrent("seq-overflow", overflowSeq)).toBe(true);
  });

  test("reconciles cross-workspace persisted defaults across workspace switches with bounded eviction", () => {
    const cache = createPersistedWorkspaceDefaultsCache();
    expect(
      reconcilePersistedWorkspaceDefaults(cache, {
        workspaceId: "ws-a",
        defaultInstanceId: "codex",
        defaultModelId: "gpt-5",
        defaultPermissionMode: "ask",
      }),
    ).toEqual({
      instanceChanged: false,
      modelChanged: false,
      permissionChanged: false,
    });

    expect(
      reconcilePersistedWorkspaceDefaults(cache, {
        workspaceId: "ws-b",
        defaultInstanceId: "claude",
        defaultModelId: null,
        defaultPermissionMode: null,
      }),
    ).toEqual({
      instanceChanged: false,
      modelChanged: false,
      permissionChanged: false,
    });

    expect(
      reconcilePersistedWorkspaceDefaults(cache, {
        workspaceId: "ws-a",
        defaultInstanceId: "codex",
        defaultModelId: null,
        defaultPermissionMode: "read_only",
      }),
    ).toEqual({
      instanceChanged: false,
      modelChanged: true,
      permissionChanged: true,
    });

    for (let index = 0; index < 128; index += 1) {
      reconcilePersistedWorkspaceDefaults(cache, {
        workspaceId: `ws-${index}`,
        defaultInstanceId: null,
        defaultModelId: null,
        defaultPermissionMode: null,
      });
    }
    expect(cache.size).toBe(128);
    expect(cache.has("ws-b")).toBe(false);
    expect(cache.has("ws-127")).toBe(true);
  });

  test("serializes preset persistence, rolls back on failure, and surfaces errorId toast", async () => {
    const toastCapture = createToastCapture();
    let rolledBack = false;
    let activeCalls = 0;
    let peakCalls = 0;
    const failure: CommandFailureEnvelope = {
      code: "database_error",
      errorId: "err-preset-rb-1",
      detail: "write failed",
    };

    installTestTransports({
      agent: {
        updateWorkspaceDefaults: async () => {
          activeCalls += 1;
          peakCalls = Math.max(peakCalls, activeCalls);
          await Bun.sleep(10);
          activeCalls -= 1;
          throw failure;
        },
      },
    });

    try {
      const mutex = new Mutex();
      const [first, second] = await Promise.all([
        persistWorkspaceDefaultsSerialized({
          mutex,
          workspaceId: "ws-a",
          defaultInstanceId: "codex",
          defaultModelId: "gpt-5",
          defaultPermissionMode: "auto_edit",
          onSuccess: () => {},
          onFailureRollback: () => {
            rolledBack = true;
          },
        }),
        persistWorkspaceDefaultsSerialized({
          mutex,
          workspaceId: "ws-a",
          defaultInstanceId: "codex",
          defaultModelId: "gpt-5.4",
          defaultPermissionMode: "read_only",
          onSuccess: () => {},
        }),
      ]);
      expect(first).toBe(false);
      expect(second).toBe(false);
      expect(peakCalls).toBe(1);
      expect(rolledBack).toBe(true);
      expect(toastCapture.latestError()).toContain("err-preset-rb-1");
    } finally {
      toastCapture.dispose();
    }
  });

  test("bounds shared workspacePresetMutexes cache at MAX_WORKSPACE_PRESET_MUTEXES (64)", async () => {
    let releaseFirst: (() => void) | undefined;
    let markFirstEntered: (() => void) | undefined;
    const firstEntered = new Promise<void>((resolve) => {
      markFirstEntered = resolve;
    });
    let inFlightForWs0 = 0;
    let peakForWs0 = 0;
    let ws0Calls = 0;
    installTestTransports({
      agent: {
        updateWorkspaceDefaults: async (input) => {
          if (input.workspaceId === "ws-mutex-0") {
            ws0Calls += 1;
            const callIdx = ws0Calls;
            inFlightForWs0 += 1;
            peakForWs0 = Math.max(peakForWs0, inFlightForWs0);
            if (callIdx === 1) {
              markFirstEntered?.();
              await new Promise<void>((resolve) => {
                releaseFirst = resolve;
              });
            }
            inFlightForWs0 -= 1;
          }
          return {
            id: input.workspaceId,
            path: `/tmp/${input.workspaceId}`,
            name: input.workspaceId,
            isGitRepo: false,
            available: true,
            gitBranch: null,
            defaultInstanceId: input.defaultInstanceId,
            defaultModelId: input.defaultModelId,
            defaultPermissionMode: input.defaultPermissionMode,
            autoRunWorktreeSetup: false,
            createdAt: 1,
            updatedAt: 1,
            lastOpenedAt: 1,
          };
        },
      },
    });

    const first = persistWorkspaceDefaultsSerialized({
      workspaceId: "ws-mutex-0",
      defaultInstanceId: "codex",
      defaultModelId: "gpt-5",
      defaultPermissionMode: "ask",
      onSuccess: () => {},
    });
    await firstEntered;

    let secondSettled = false;
    let second: Promise<boolean> | undefined;
    try {
      // Fill remaining slots to exact bound (64 total distinct workspaces; ws-mutex-0 stays cached).
      const fillers: Promise<boolean>[] = [];
      for (let i = 1; i < MAX_WORKSPACE_PRESET_MUTEXES; i += 1) {
        fillers.push(
          persistWorkspaceDefaultsSerialized({
            workspaceId: `ws-mutex-${i}`,
            defaultInstanceId: "codex",
            defaultModelId: "gpt-5",
            defaultPermissionMode: "ask",
            onSuccess: () => {},
          }),
        );
      }
      await Promise.all(fillers);

      // At exact bound (64), ws-mutex-0 is still retained and serializes behind `first`.
      second = persistWorkspaceDefaultsSerialized({
        workspaceId: "ws-mutex-0",
        defaultInstanceId: "codex",
        defaultModelId: "gpt-5",
        defaultPermissionMode: "auto_edit",
        onSuccess: () => {},
      }).then((ok) => {
        secondSettled = true;
        return ok;
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(secondSettled).toBe(false);
      expect(ws0Calls).toBe(1);
      expect(peakForWs0).toBe(1);

      // Touching 64 distinct new workspaces evicts ws-mutex-0 beyond MAX_WORKSPACE_PRESET_MUTEXES.
      const evictFillers: Promise<boolean>[] = [];
      for (let i = 0; i < MAX_WORKSPACE_PRESET_MUTEXES; i += 1) {
        evictFillers.push(
          persistWorkspaceDefaultsSerialized({
            workspaceId: `ws-evict-${i}`,
            defaultInstanceId: "codex",
            defaultModelId: "gpt-5",
            defaultPermissionMode: "ask",
            onSuccess: () => {},
          }),
        );
      }
      await Promise.all(evictFillers);

      // Evicted ws-mutex-0 allocates a fresh mutex and completes while `first` & `second` remain held.
      const thirdOk = await persistWorkspaceDefaultsSerialized({
        workspaceId: "ws-mutex-0",
        defaultInstanceId: "codex",
        defaultModelId: "gpt-5",
        defaultPermissionMode: "read_only",
        onSuccess: () => {},
      });
      expect(thirdOk).toBe(true);
      expect(peakForWs0).toBe(2);
      expect(secondSettled).toBe(false);
    } finally {
      releaseFirst?.();
    }
    await Promise.all([first, second]);
    expect(secondSettled).toBe(true);
    expect(ws0Calls).toBe(3);
  });

  test("bounds workspaceReasoningEfforts at MAX_WORKSPACE_REASONING_EFFORT_ENTRIES (256) in applySettingsPatch", () => {
    const filled = Object.fromEntries(
      Array.from(
        { length: MAX_WORKSPACE_REASONING_EFFORT_ENTRIES },
        (_, idx) => [`ws-${String(idx).padStart(3, "0")}:codex`, "high"],
      ),
    );
    const atLimit = {
      ...DEFAULT_DESKTOP_SETTINGS,
      workspaceReasoningEfforts: filled,
    };
    expect(Object.keys(atLimit.workspaceReasoningEfforts)).toHaveLength(
      MAX_WORKSPACE_REASONING_EFFORT_ENTRIES,
    );

    const overflowed = applySettingsPatch(atLimit, {
      workspaceReasoningEffort: {
        scopeKey: "ws-new:codex",
        reasoningEffort: "low",
      },
    });
    expect(Object.keys(overflowed.workspaceReasoningEfforts)).toHaveLength(
      MAX_WORKSPACE_REASONING_EFFORT_ENTRIES,
    );
    expect(overflowed.workspaceReasoningEfforts["ws-new:codex"]).toBe("low");
    expect(
      overflowed.workspaceReasoningEfforts["ws-000:codex"],
    ).toBeUndefined();
  });

  test("startNewThread pre-selects workspace in HomeView and bumps homeComposerFocusNonce without creating a thread", () => {
    useNavigationStore.setState({
      activeView: "schedules",
      activeThreadId: "thread-existing",
      activeWorkspaceId: "ws-other",
      homeComposerFocusNonce: 0,
    });
    useNavigationStore.getState().startNewThread("ws-defaults-1");
    const state = useNavigationStore.getState();
    expect(state.activeView).toBe("home");
    expect(state.activeThreadId).toBeNull();
    expect(state.activeWorkspaceId).toBe("ws-defaults-1");
    expect(state.homeComposerFocusNonce).toBe(1);

    useNavigationStore.getState().startNewThread("ws-defaults-1");
    expect(useNavigationStore.getState().homeComposerFocusNonce).toBe(2);
  });

  test("resolveWorkspaceExecutionPreset preserves explicit workspace full_access and guards disabled-instance model leakage", () => {
    const settings = {
      ...DEFAULT_DESKTOP_SETTINGS,
      workspaceReasoningEfforts: { "ws-defaults-1:codex": "xhigh" },
      providerInstances: {
        claude: {
          ...DEFAULT_DESKTOP_SETTINGS.providerInstances.claude,
          id: "claude",
          providerKind: "claude",
          displayName: "Claude Primary",
          enabled: true,
          builtinDefault: true,
          lastPermissionMode: "full_access",
          lastModelId: "claude-seed",
          lastReasoningEffort: "low",
        },
        codex: {
          ...DEFAULT_DESKTOP_SETTINGS.providerInstances.codex,
          id: "codex",
          providerKind: "codex",
          displayName: "Codex Work",
          enabled: true,
          builtinDefault: false,
          lastPermissionMode: "full_access",
          lastModelId: "codex-seed",
          lastReasoningEffort: "medium",
        },
      },
    } as DesktopSettings;

    // Explicit workspace full_access is preserved (never clamped to ask), while global seed full_access clamps to ask.
    const explicitFull = makeWorkspace({
      defaultInstanceId: "claude",
      defaultModelId: "claude-sonnet-4",
      defaultPermissionMode: "full_access",
    });
    expect(
      resolveWorkspaceExecutionPreset({
        workspace: explicitFull,
        fallbackInstanceId: "codex",
        enabledInstanceIds: new Set(["claude", "codex"]),
        settings,
      }),
    ).toEqual({
      instanceId: "claude",
      permissionMode: "full_access",
      modelId: "claude-sonnet-4",
      reasoningEffort: "low",
    });

    const unsetPermission = makeWorkspace({
      defaultInstanceId: "removed-instance",
      defaultModelId: "stale-model",
      defaultPermissionMode: null,
    });
    expect(
      resolveWorkspaceExecutionPreset({
        workspace: unsetPermission,
        fallbackInstanceId: "codex",
        enabledInstanceIds: new Set(["claude", "codex"]),
        settings,
      }),
    ).toEqual({
      instanceId: "codex",
      permissionMode: "ask",
      modelId: "codex-seed",
      reasoningEffort: "xhigh",
    });

    const ordered = orderProviderInstances([
      settings.providerInstances.codex,
      settings.providerInstances.claude,
    ]);
    expect(ordered.map((entry) => entry.id)).toEqual(["claude", "codex"]);
    expect(
      resolveInstanceSwitcherLabel(settings.providerInstances.codex, ordered)
        .label,
    ).toBe("Codex Work");
  });
});
