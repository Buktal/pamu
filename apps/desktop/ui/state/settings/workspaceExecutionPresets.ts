/**
 * Single-source helpers for workspace-scoped execution preset scope keys, global seed clamping
 * (preventing unconfirmed `full_access` propagation), and FIFO-serialized preset persistence.
 */

import type { PermissionMode } from "@pamu/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { Mutex } from "es-toolkit";
import { LRUCache } from "lru-cache";
import { updateWorkspaceDefaults } from "@/agent/client";
import { WORKSPACES_QUERY_KEY } from "@/state/queries";
import { appToast } from "@/state/toast";
import { useSettingsStore } from "./settingsStore";

const MAX_WORKSPACE_PRESET_MUTEXES = 64;

const workspacePresetMutexes = new LRUCache<string, Mutex>({
  max: MAX_WORKSPACE_PRESET_MUTEXES,
});

// Returns the shared FIFO mutex serializing workspace-default mutations for one workspace ID.
function getWorkspacePresetMutex(workspaceId: string): Mutex {
  let mutex = workspacePresetMutexes.get(workspaceId);
  if (!mutex) {
    mutex = new Mutex();
    workspacePresetMutexes.set(workspaceId, mutex);
  }
  return mutex;
}

// Formats the canonical `<workspaceId>:<instanceId>` sticky preset scope key.
export function buildWorkspaceInstanceScopeKey(
  workspaceId: string,
  instanceId: string,
): string {
  return `${workspaceId}:${instanceId}`;
}

// Clamps persisted global provider permission seeds so unconfigured directories never inherit full_access.
export function clampGlobalSeedPermissionMode(
  mode: PermissionMode | null | undefined,
): PermissionMode {
  return !mode || mode === "full_access" ? "ask" : mode;
}

export interface PersistWorkspaceDefaultsParams {
  mutex?: Mutex;
  workspaceId: string;
  defaultInstanceId: string;
  defaultModelId: string | null;
  defaultPermissionMode: PermissionMode;
  onSuccess?: () => Promise<unknown> | unknown;
  onFailureRollback?: () => void;
}

// Serializes one workspace-defaults mutation under a per-workspace mutex and surfaces errors via toast.
export async function persistWorkspaceDefaultsSerialized(
  params: PersistWorkspaceDefaultsParams,
): Promise<boolean> {
  const {
    workspaceId,
    defaultInstanceId,
    defaultModelId,
    defaultPermissionMode,
    onSuccess,
    onFailureRollback,
  } = params;
  const mutex = params.mutex ?? getWorkspacePresetMutex(workspaceId);
  await mutex.acquire();
  try {
    await updateWorkspaceDefaults({
      workspaceId,
      defaultInstanceId,
      defaultModelId,
      defaultPermissionMode,
    });
    await onSuccess?.();
    return true;
  } catch (error) {
    onFailureRollback?.();
    appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
    return false;
  } finally {
    mutex.release();
  }
}

export interface StickyExecutionPresetsParams {
  workspaceId: string | null;
  instanceId: string;
  modelId: string | null;
  permissionMode: PermissionMode;
  reasoningEffort?: string | null;
  updateWorkspace: boolean;
  updateProviderPermission?: boolean;
  updateProviderModelAndEffort?: boolean;
  queryClient: QueryClient;
}

// Persists sticky workspace, scoped reasoning effort, and safe global provider presets consistently.
export function persistStickyWorkspaceAndProviderPresets(
  params: StickyExecutionPresetsParams,
): void {
  const {
    workspaceId,
    instanceId,
    modelId,
    permissionMode,
    reasoningEffort,
    updateWorkspace,
    updateProviderPermission = false,
    updateProviderModelAndEffort = false,
    queryClient,
  } = params;
  if (workspaceId) {
    if (updateWorkspace) {
      void persistWorkspaceDefaultsSerialized({
        workspaceId,
        defaultInstanceId: instanceId,
        defaultModelId: modelId,
        defaultPermissionMode: permissionMode,
        onSuccess: () =>
          queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
      });
    }
    if (reasoningEffort !== undefined) {
      void useSettingsStore
        .getState()
        .setWorkspaceReasoningEffort(
          buildWorkspaceInstanceScopeKey(workspaceId, instanceId),
          reasoningEffort,
        )
        .catch((error) => {
          appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
        });
    }
  }
  const providerPatch: {
    lastPermissionMode?: PermissionMode;
    lastModelId?: string | null;
    lastReasoningEffort?: string | null;
  } = {};
  if (updateProviderPermission && permissionMode !== "full_access") {
    providerPatch.lastPermissionMode = permissionMode;
  }
  if (updateProviderModelAndEffort) {
    providerPatch.lastModelId = modelId;
    providerPatch.lastReasoningEffort = reasoningEffort ?? null;
  }
  if (Object.keys(providerPatch).length > 0) {
    void useSettingsStore
      .getState()
      .setProviderExecutionDefaults(instanceId, providerPatch)
      .catch((error) => {
        appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
      });
  }
}
