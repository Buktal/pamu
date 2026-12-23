/**
 * Acceptance tests for Workspace Default Presets UI and persistence:
 * draft creation/clearing, `agent_update_workspace_defaults` invocation + `WORKSPACES_QUERY_KEY`
 * cache invalidation, `errorId` preservation on failure, and sidebar/dialog markup.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { CommandFailureEnvelope, Workspace } from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { createToastCapture } from "#test/support/toastCapture";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { Dialog } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WorkspaceDefaultsDialogBody } from "@/features/shell/sidebar/WorkspaceDefaultsDialog";
import { WorkspaceSidebarGroup } from "@/features/shell/sidebar/WorkspaceSidebarGroup";
import {
  createClearedWorkspaceDefaultsDraft,
  createWorkspaceDefaultsDraft,
  saveWorkspaceDefaults,
} from "@/features/shell/sidebar/workspaceDefaultsModel";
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
});
