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
  persistWorkspacePresetSerialized,
  pruneScopedWorkspaceOverrides,
  pruneWorkspaceInstanceOverride,
  reconcilePersistedWorkspaceDefaults,
} from "@/features/shell/home/useHomeExecutionPresets";
import { WorkspaceSidebarGroup } from "@/features/shell/sidebar/WorkspaceSidebarGroup";
import { resolveWorkspaceQuickThreadOptions } from "@/features/shell/sidebar/workspaceDefaultsModel";
import { PermissionModeSelector } from "@/features/threads/composer/permission/PermissionModeSelector";
import { useNavigationStore } from "@/state";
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
          hasArchivedThreads={false}
          locale="en-US"
          hostActionsAvailable={true}
          onToggleCollapse={() => {}}
          onSelectThread={() => {}}
          onQuickNewThread={() => {}}
          onRelocate={() => {}}
          onRemoveEmpty={() => {}}
          onRenameThread={async () => true}
          onTogglePinThread={async () => {}}
          onArchiveThread={async () => {}}
          onRequestDeleteThread={() => {}}
        />
      </TooltipProvider>,
    );
    expect(sidebarHtml).toContain('data-testid="workspace-more-actions"');
    expect(sidebarHtml).not.toContain("workspace-defaults");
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
      resolveWorkspaceQuickThreadOptions({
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
      resolveWorkspaceQuickThreadOptions({
        workspace: disabledWs,
        fallbackInstanceId: "codex-main",
        enabledInstanceIds: enabledIds,
      }),
    ).toEqual({
      instanceId: "codex-main",
      permissionMode: "full_access",
    });

    expect(
      pruneWorkspaceInstanceOverride(
        { "ws-1": "codex", "ws-2": "claude" },
        "ws-1",
      ),
    ).toEqual({ "ws-2": "claude" });
    expect(
      pruneScopedWorkspaceOverrides(
        { "ws-1:codex": "gpt-5", "ws-2:codex": "gpt-5.4" },
        "ws-1",
      ),
    ).toEqual({ "ws-2:codex": "gpt-5.4" });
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
      message: "write failed",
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
        persistWorkspacePresetSerialized({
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
        persistWorkspacePresetSerialized({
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
});
