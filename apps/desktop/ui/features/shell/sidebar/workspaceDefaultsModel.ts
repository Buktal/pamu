/**
 * Pure draft model and save command for Workspace Default Presets (`agent_update_workspace_defaults`).
 */

import type { PermissionMode, Workspace } from "@pamu/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { updateWorkspaceDefaults } from "@/agent/client";
import { appToast, WORKSPACES_QUERY_KEY } from "@/state";

export interface WorkspaceDefaultsDraft {
  defaultInstanceId: string | null;
  defaultModelId: string | null;
  defaultPermissionMode: PermissionMode | null;
}

// Initializes an editable workspace defaults draft from a persisted `Workspace` record.
export function createWorkspaceDefaultsDraft(
  workspace: Workspace,
): WorkspaceDefaultsDraft {
  return {
    defaultInstanceId: workspace.defaultInstanceId ?? null,
    defaultModelId: workspace.defaultModelId ?? null,
    defaultPermissionMode: workspace.defaultPermissionMode ?? null,
  };
}

// Returns an all-cleared draft restoring global defaults across instance, model, and permission mode.
export function createClearedWorkspaceDefaultsDraft(): WorkspaceDefaultsDraft {
  return {
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
  };
}

// Resolves the provider instance backing the model catalog picker in Workspace Defaults,
// preferring an explicit workspace override, then the global active default, then the first enabled entry.
export function resolveEffectiveDefaultsModelInstance<
  T extends { instance: { id: string; enabled: boolean } },
>(params: {
  instances: readonly T[];
  defaultInstanceId: string | null;
  globalActiveInstance: T | null;
}): T | null {
  const { instances, defaultInstanceId, globalActiveInstance } = params;
  const selected = defaultInstanceId
    ? (instances.find((entry) => entry.instance.id === defaultInstanceId) ??
      null)
    : null;
  const firstEnabled =
    instances.find((entry) => entry.instance.enabled) ?? null;
  return selected ?? globalActiveInstance ?? firstEnabled;
}

// Resolves quick-new-thread instance, model, and permission overrides from persisted workspace defaults
// without leaking a cross-provider `defaultModelId` when the preferred instance is missing or disabled.
export function resolveWorkspaceQuickThreadOptions(params: {
  workspace: Workspace;
  fallbackInstanceId: string;
  enabledInstanceIds: ReadonlySet<string>;
}): {
  instanceId: string;
  modelId?: string;
  permissionMode?: PermissionMode;
} {
  const { workspace, fallbackInstanceId, enabledInstanceIds } = params;
  const preferredInstanceId = workspace.defaultInstanceId ?? null;
  const instanceId =
    preferredInstanceId && enabledInstanceIds.has(preferredInstanceId)
      ? preferredInstanceId
      : fallbackInstanceId;
  const workspaceMatchesInstance =
    !preferredInstanceId || preferredInstanceId === instanceId;
  return {
    instanceId,
    ...(workspaceMatchesInstance && workspace.defaultModelId
      ? { modelId: workspace.defaultModelId }
      : {}),
    ...(workspace.defaultPermissionMode
      ? { permissionMode: workspace.defaultPermissionMode }
      : {}),
  };
}

// Commits updated workspace default presets via `agent_update_workspace_defaults`, invalidates cache, and notifies via toast.
export async function saveWorkspaceDefaults(params: {
  workspaceId: string;
  draft: WorkspaceDefaultsDraft;
  queryClient: QueryClient;
  savedToastMessage: string;
}): Promise<Workspace | null> {
  const { workspaceId, draft, queryClient, savedToastMessage } = params;
  try {
    const updated = await updateWorkspaceDefaults({
      workspaceId,
      defaultInstanceId: draft.defaultInstanceId,
      defaultModelId: draft.defaultModelId,
      defaultPermissionMode: draft.defaultPermissionMode,
    });
    await queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
    appToast.success(savedToastMessage);
    return updated;
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
    return null;
  }
}
