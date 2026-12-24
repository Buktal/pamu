/**
 * Acceptance tests for Workspace Default Presets UI and persistence:
 * draft creation/clearing, `agent_update_workspace_defaults` invocation + `WORKSPACES_QUERY_KEY`
 * cache invalidation, `errorId` preservation on failure, and sidebar/dialog markup.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { CommandFailureEnvelope, Workspace } from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { Mutex } from "es-toolkit";
import { renderToStaticMarkup } from "react-dom/server";
import { createToastCapture } from "#test/support/toastCapture";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { Dialog } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  createPersistedWorkspaceDefaultsCache,
  persistWorkspacePresetSerialized,
  pruneScopedWorkspaceOverrides,
  pruneWorkspaceInstanceOverride,
  reconcilePersistedWorkspaceDefaults,
} from "@/features/shell/home/useHomeExecutionPresets";
import { WorkspaceDefaultsDialogBody } from "@/features/shell/sidebar/WorkspaceDefaultsDialog";
import { WorkspaceSidebarGroup } from "@/features/shell/sidebar/WorkspaceSidebarGroup";
import {
  createClearedWorkspaceDefaultsDraft,
  createWorkspaceDefaultsDraft,
  resolveEffectiveDefaultsModelInstance,
  resolveWorkspaceQuickThreadOptions,
  saveWorkspaceDefaults,
} from "@/features/shell/sidebar/workspaceDefaultsModel";
import { PermissionModeSelector } from "@/features/threads/composer/permission/PermissionModeSelector";
import { WORKSPACES_QUERY_KEY } from "@/state";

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

describe("Workspace default presets model, IPC save, and dialog UI", () => {
  afterEach(() => {
    resetTestTransports();
  });

  test("creates editable and cleared workspace defaults drafts", () => {
    const workspace = makeWorkspace();
    expect(createWorkspaceDefaultsDraft(workspace)).toEqual({
      defaultInstanceId: "codex-main",
      defaultModelId: "gpt-5.4",
      defaultPermissionMode: "auto_edit",
    });
    expect(createClearedWorkspaceDefaultsDraft()).toEqual({
      defaultInstanceId: null,
      defaultModelId: null,
      defaultPermissionMode: null,
    });
  });

  test("persists workspace defaults via IPC, invalidates WORKSPACES_QUERY_KEY, and shows success toast", async () => {
    const toastCapture = createToastCapture();
    const receivedParams: Array<{
      workspaceId: string;
      defaultInstanceId: string | null;
      defaultModelId: string | null;
      defaultPermissionMode: string | null;
    }> = [];
    const updatedWorkspace = makeWorkspace({
      defaultInstanceId: null,
      defaultModelId: null,
      defaultPermissionMode: "read_only",
    });

    installTestTransports({
      agent: {
        updateWorkspaceDefaults: async (params) => {
          receivedParams.push(params);
          return updatedWorkspace;
        },
      },
    });

    const queryClient = new QueryClient();
    const invalidateSpy = spyOn(queryClient, "invalidateQueries");

    try {
      const saved = await saveWorkspaceDefaults({
        workspaceId: updatedWorkspace.id,
        draft: {
          defaultInstanceId: null,
          defaultModelId: null,
          defaultPermissionMode: "read_only",
        },
        queryClient,
        savedToastMessage: "Workspace defaults saved",
      });

      expect(saved).toEqual(updatedWorkspace);
      expect(receivedParams).toEqual([
        {
          workspaceId: "ws-defaults-1",
          defaultInstanceId: null,
          defaultModelId: null,
          defaultPermissionMode: "read_only",
        },
      ]);
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: WORKSPACES_QUERY_KEY,
      });
      expect(toastCapture.latestNotice()).toBe("Workspace defaults saved");
    } finally {
      invalidateSpy.mockRestore();
      toastCapture.dispose();
    }
  });

  test("preserves CommandFailure errorId toast when updateWorkspaceDefaults fails", async () => {
    const toastCapture = createToastCapture();
    const failure: CommandFailureEnvelope = {
      code: "invalid_path",
      message: "Workspace record missing",
      errorId: "err-ws-defaults-999",
    };

    installTestTransports({
      agent: {
        updateWorkspaceDefaults: async () => {
          throw failure;
        },
      },
    });

    try {
      const saved = await saveWorkspaceDefaults({
        workspaceId: "ws-missing",
        draft: createClearedWorkspaceDefaultsDraft(),
        queryClient: new QueryClient(),
        savedToastMessage: "Saved",
      });

      expect(saved).toBeNull();
      const latest = toastCapture.toasts[toastCapture.toasts.length - 1];
      expect(latest?.data?.failureEnvelope?.errorId).toBe(
        "err-ws-defaults-999",
      );
    } finally {
      toastCapture.dispose();
    }
  });

  test("renders workspace defaults trigger in WorkspaceSidebarGroup and controls in WorkspaceDefaultsDialogBody", () => {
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
          onSelectWorkspace={() => {}}
          onSelectThread={() => {}}
          onQuickNewThread={() => {}}
          onEditDefaults={() => {}}
          onRelocate={() => {}}
          onRemoveEmpty={() => {}}
          onRenameThread={async () => true}
          onTogglePinThread={async () => {}}
          onArchiveThread={async () => {}}
          onExportThread={async () => {}}
          onRequestDeleteThread={() => {}}
        />
      </TooltipProvider>,
    );
    expect(sidebarHtml).toContain('data-testid="workspace-more-actions"');

    const dialogHtml = renderToStaticMarkup(
      <TooltipProvider>
        <Dialog open={true}>
          <WorkspaceDefaultsDialogBody
            workspace={workspace}
            instances={[]}
            draft={createWorkspaceDefaultsDraft(workspace)}
            onDraftChange={() => {}}
            onSave={() => {}}
            onCancel={() => {}}
          />
        </Dialog>
      </TooltipProvider>,
    );
    expect(dialogHtml).toContain(
      'data-testid="workspace-defaults-dialog-body"',
    );
    expect(dialogHtml).toContain(
      'data-testid="workspace-defaults-instance-trigger"',
    );
    expect(dialogHtml).toContain(
      'data-testid="workspace-defaults-clear-model"',
    );
    expect(dialogHtml).toContain(
      'data-testid="workspace-defaults-clear-permission"',
    );
    expect(dialogHtml).toContain('data-testid="workspace-defaults-reset-all"');
    expect(dialogHtml).toContain('data-testid="workspace-defaults-save"');
  });

  test("renders unset PermissionModeSelector cleanly and resolves quick-new-thread presets safely", () => {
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
    expect(
      resolveWorkspaceQuickThreadOptions({
        workspace: ws,
        fallbackInstanceId: "codex-main",
        enabledInstanceIds: enabledIds,
      }),
    ).toEqual({
      instanceId: "claude-alt",
      modelId: "claude-sonnet-4",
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

    // Home override pruning removes only the updated workspace's stale entries.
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

    // Following global default picks the global active instance ahead of `enabledInstances[0]`.
    const codexFirst = { instance: { id: "codex-first", enabled: true } };
    const claudeActive = { instance: { id: "claude-active", enabled: true } };
    expect(
      resolveEffectiveDefaultsModelInstance({
        instances: [codexFirst, claudeActive],
        defaultInstanceId: null,
        globalActiveInstance: claudeActive,
      }),
    ).toBe(claudeActive);
    expect(
      resolveEffectiveDefaultsModelInstance({
        instances: [codexFirst, claudeActive],
        defaultInstanceId: "codex-first",
        globalActiveInstance: claudeActive,
      }),
    ).toBe(codexFirst);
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

    // Switching to Workspace B does not drop Workspace A's baseline.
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

    // Returning to Workspace A after external edits detects changed defaults so stale overrides prune.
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

    // Filling past the 128-workspace bound evicts the oldest tracked workspace cleanly.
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
});
