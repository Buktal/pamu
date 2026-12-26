/**
 * Pure preset resolution helper for quick-new-thread creation from persisted workspace
 * defaults and per-`<workspaceId>:<instanceId>` sticky reasoning effort memories.
 */

import type {
  DesktopSettings,
  PermissionMode,
  Workspace,
} from "@pamu/contracts";
import { resolveProviderSeedExecutionSettings } from "@/features/threads/composer";
import { buildWorkspaceInstanceScopeKey } from "@/state";

// Resolves quick-new-thread instance, model, reasoning effort, and permission mode from sticky workspace defaults.
export function resolveWorkspaceQuickThreadOptions(params: {
  workspace: Workspace;
  fallbackInstanceId: string;
  enabledInstanceIds: ReadonlySet<string>;
  settings?: DesktopSettings;
}): {
  instanceId: string;
  modelId?: string;
  reasoningEffort?: string;
  permissionMode?: PermissionMode;
} {
  const { workspace, fallbackInstanceId, enabledInstanceIds, settings } =
    params;
  const preferredInstanceId = workspace.defaultInstanceId ?? null;
  const instanceId =
    preferredInstanceId && enabledInstanceIds.has(preferredInstanceId)
      ? preferredInstanceId
      : fallbackInstanceId;
  const workspaceMatchesInstance =
    !preferredInstanceId || preferredInstanceId === instanceId;
  const seed = settings
    ? resolveProviderSeedExecutionSettings(settings, instanceId)
    : null;
  const scopeKey = buildWorkspaceInstanceScopeKey(workspace.id, instanceId);
  const modelId =
    (workspaceMatchesInstance && workspace.defaultModelId
      ? workspace.defaultModelId
      : null) ??
    seed?.modelId ??
    null;
  const reasoningEffort =
    settings?.workspaceReasoningEfforts?.[scopeKey] ??
    seed?.reasoningEffort ??
    null;
  const permissionMode =
    workspace.defaultPermissionMode ?? seed?.permissionMode ?? null;
  return {
    instanceId,
    ...(modelId ? { modelId } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  };
}
