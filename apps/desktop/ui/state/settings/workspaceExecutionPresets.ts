/**
 * Single-source helpers for workspace-scoped execution preset scope keys, global seed clamping
 * (preventing unconfirmed `full_access` propagation), and FIFO-serialized preset persistence.
 */

import type {
  DesktopSettings,
  ModelInfo,
  PermissionMode,
  Workspace,
} from "@pamu/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { Mutex } from "es-toolkit";
import { LRUCache } from "lru-cache";
import { updateWorkspaceDefaults } from "@/agent/client";
import { setBoundedRecordEntry } from "@/lib/utils";
import { WORKSPACES_QUERY_KEY } from "@/state/queries";
import { appToast } from "@/state/toast";
import { useSettingsStore } from "./settingsStore";

/** Explicit upper bound on per-workspace execution preset snapshots and optimistic override maps. */
export const MAX_TRACKED_PERSISTED_WORKSPACES = 128;

/** Explicit upper bound on scoped rollback sequence counters (`4` override buckets per workspace). */
export const MAX_ROLLBACK_SEQUENCE_KEYS = MAX_TRACKED_PERSISTED_WORKSPACES * 4;

/** Immutable LRU-bounded override map keeping `entries` and access `order` strictly synchronized. */
export interface BoundedOverrideMap<T> {
  readonly entries: Record<string, T>;
  readonly order: string[];
}

// Creates an empty LRU-bounded optimistic override map.
export function createBoundedOverrideMap<T>(): BoundedOverrideMap<T> {
  return { entries: {}, order: [] };
}

// Inserts, refreshes, or deletes one key inside an immutable `BoundedOverrideMap`.
export function setBoundedOverrideEntry<T>(
  state: BoundedOverrideMap<T>,
  key: string,
  value: T | undefined,
  maxEntries: number = MAX_TRACKED_PERSISTED_WORKSPACES,
): BoundedOverrideMap<T> {
  const next = setBoundedRecordEntry(
    state.entries,
    state.order,
    key,
    value,
    key,
    maxEntries,
  );
  return { entries: next.record, order: next.order };
}

// Removes all override keys matching `predicate` from both `entries` and `order` in lockstep.
export function pruneBoundedOverrides<T>(
  state: BoundedOverrideMap<T>,
  predicate: (key: string) => boolean,
): BoundedOverrideMap<T> {
  let changed = false;
  const entries: Record<string, T> = {};
  for (const [key, value] of Object.entries(state.entries)) {
    if (predicate(key)) {
      changed = true;
    } else {
      entries[key] = value;
    }
  }
  const order = state.order.filter((key) => !predicate(key));
  if (!changed && order.length === state.order.length) {
    return state;
  }
  return { entries, order };
}

/** Bounded monotonic sequence tracker guarding optimistic rollback closures against stale writes. */
export interface BoundedRollbackSequencer {
  next: (key: string) => number;
  isCurrent: (key: string, seq: number) => boolean;
}

// Creates an LRU-bounded optimistic rollback sequencer capped at `maxKeys` scope keys.
export function createBoundedRollbackSequencer(
  maxKeys: number = MAX_ROLLBACK_SEQUENCE_KEYS,
): BoundedRollbackSequencer {
  const seqByKey = new LRUCache<string, number>({ max: maxKeys });
  let globalSeq = 0;
  return {
    next: (key: string) => {
      globalSeq += 1;
      seqByKey.set(key, globalSeq);
      return globalSeq;
    },
    isCurrent: (key: string, seq: number) => seqByKey.peek(key) === seq,
  };
}

export const MAX_WORKSPACE_PRESET_MUTEXES = 64;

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

export interface ProviderExecutionSeed {
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
}

// Resolves a provider instance's global permission mode seed, clamping full_access to ask.
export function resolveProviderSeedPermissionMode(
  settings: DesktopSettings,
  instanceId: string,
): PermissionMode {
  return clampGlobalSeedPermissionMode(
    settings.providerInstances[instanceId]?.lastPermissionMode,
  );
}

// Resolves a provider instance's persisted seed execution settings for newly created threads.
export function resolveProviderSeedExecutionSettings(
  settings: DesktopSettings,
  instanceId: string,
): ProviderExecutionSeed {
  const pref = settings.providerInstances[instanceId];
  return {
    permissionMode: resolveProviderSeedPermissionMode(settings, instanceId),
    modelId: pref?.lastModelId?.trim() || null,
    reasoningEffort: pref?.lastReasoningEffort?.trim() || null,
  };
}

// Resolves effective workspace execution presets with instance-match guards, catalog availability checks, and unscoped full_access preservation.
export function resolveWorkspaceExecutionPreset(params: {
  workspace: Workspace | null | undefined;
  fallbackInstanceId: string;
  enabledInstanceIds: ReadonlySet<string>;
  targetInstanceId?: string | null;
  settings?: DesktopSettings;
  availableModels?: readonly Pick<ModelInfo, "id">[];
}): {
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
} {
  const {
    workspace,
    fallbackInstanceId,
    enabledInstanceIds,
    targetInstanceId,
    settings,
    availableModels,
  } = params;
  const preferredInstanceId = workspace?.defaultInstanceId ?? null;
  const baselineInstanceId =
    preferredInstanceId && enabledInstanceIds.has(preferredInstanceId)
      ? preferredInstanceId
      : fallbackInstanceId;
  const instanceId =
    targetInstanceId && enabledInstanceIds.has(targetInstanceId)
      ? targetInstanceId
      : baselineInstanceId;
  const workspaceMatchesInstance =
    Boolean(workspace) &&
    (!preferredInstanceId || preferredInstanceId === instanceId);
  const seed: ProviderExecutionSeed = settings
    ? resolveProviderSeedExecutionSettings(settings, instanceId)
    : { permissionMode: "ask", modelId: null, reasoningEffort: null };
  const permissionMode =
    workspace?.defaultPermissionMode ?? seed.permissionMode;
  const availableModelIds =
    availableModels && availableModels.length > 0
      ? new Set(availableModels.map((model) => model.id.trim().toLowerCase()))
      : null;
  const isModelAvailable = (candidate: string | null): boolean => {
    if (!candidate) return false;
    if (!availableModelIds) return true;
    return availableModelIds.has(candidate.trim().toLowerCase());
  };
  const workspaceModelId =
    workspaceMatchesInstance && workspace?.defaultModelId
      ? workspace.defaultModelId
      : null;
  const modelId = isModelAvailable(workspaceModelId)
    ? workspaceModelId
    : isModelAvailable(seed.modelId)
      ? seed.modelId
      : null;
  const rawReasoningEffort =
    (workspace
      ? settings?.workspaceReasoningEfforts?.[
          buildWorkspaceInstanceScopeKey(workspace.id, instanceId)
        ]
      : undefined) ?? seed.reasoningEffort;
  const reasoningEffort =
    availableModelIds && modelId === null ? null : rawReasoningEffort;
  return { instanceId, permissionMode, modelId, reasoningEffort };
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
export async function persistStickyWorkspaceAndProviderPresets(
  params: StickyExecutionPresetsParams,
): Promise<void> {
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
  const tasks: Promise<unknown>[] = [];
  if (workspaceId) {
    if (updateWorkspace) {
      tasks.push(
        persistWorkspaceDefaultsSerialized({
          workspaceId,
          defaultInstanceId: instanceId,
          defaultModelId: modelId,
          defaultPermissionMode: permissionMode,
          onSuccess: () => {
            queryClient.setQueryData<Workspace[]>(
              WORKSPACES_QUERY_KEY,
              (prev) =>
                prev?.map((ws) =>
                  ws.id === workspaceId
                    ? {
                        ...ws,
                        defaultInstanceId: instanceId,
                        defaultModelId: modelId,
                        defaultPermissionMode: permissionMode,
                      }
                    : ws,
                ),
            );
            return queryClient.invalidateQueries({
              queryKey: WORKSPACES_QUERY_KEY,
            });
          },
        }),
      );
    }
    if (reasoningEffort !== undefined) {
      tasks.push(
        useSettingsStore
          .getState()
          .setWorkspaceReasoningEffort(
            buildWorkspaceInstanceScopeKey(workspaceId, instanceId),
            reasoningEffort,
          )
          .catch((error) => {
            appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
          }),
      );
    }
  }
  const providerPatch: {
    lastPermissionMode?: PermissionMode;
    lastModelId?: string | null;
    lastReasoningEffort?: string | null;
  } = {};
  if (updateProviderPermission) {
    providerPatch.lastPermissionMode =
      clampGlobalSeedPermissionMode(permissionMode);
  }
  if (updateProviderModelAndEffort) {
    providerPatch.lastModelId = modelId;
    providerPatch.lastReasoningEffort = reasoningEffort ?? null;
  }
  if (Object.keys(providerPatch).length > 0) {
    tasks.push(
      useSettingsStore
        .getState()
        .setProviderExecutionDefaults(instanceId, providerPatch)
        .catch((error) => {
          appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
        }),
    );
  }
  await Promise.all(tasks);
}
