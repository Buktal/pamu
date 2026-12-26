/**
 * Workspace-scoped execution preset state, cross-workspace persisted-default reconciliation,
 * FIFO-serialized `updateWorkspaceDefaults` persistence, and sequence-guarded optimistic rollback.
 */

import type { PermissionMode, Workspace } from "@pamu/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Mutex } from "es-toolkit";
import type { TFunction } from "i18next";
import { LRUCache } from "lru-cache";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildInstanceProviderSettings,
  resolveInstanceSwitcherLabel,
} from "@/features/providers/providerDescriptorUi";
import {
  readinessBadgeSpec,
  useProviderInstances,
} from "@/features/providers/status";
import { resolveWorkspaceQuickThreadOptions } from "@/features/shell/sidebar/workspaceDefaultsModel";
import {
  type ProviderInstanceSwitchControl,
  resolveProviderSeedExecutionSettings,
} from "@/features/threads/composer";
import { WORKSPACES_QUERY_KEY } from "@/features/workspace/workspaceCommands";
import {
  buildWorkspaceInstanceScopeKey,
  persistWorkspaceDefaultsSerialized,
  useSettingsStore,
} from "@/state";

type HomeTranslator = TFunction;
type EnabledProviderEntries = ReturnType<
  typeof useProviderInstances
>["enabledInstances"];
type ActiveProviderEntry = ReturnType<
  typeof useProviderInstances
>["activeInstance"];

export interface HomeExecutionOverride {
  modelId: string | null;
  reasoningEffort: string | null;
}

export interface PersistedWorkspaceDefaultsTuple {
  workspaceId: string;
  defaultInstanceId: string | null;
  defaultModelId: string | null;
  defaultPermissionMode: PermissionMode | null;
}

export interface WorkspaceDefaultsDiff {
  instanceChanged: boolean;
  modelChanged: boolean;
  permissionChanged: boolean;
}

const MAX_TRACKED_PERSISTED_WORKSPACES = 128;

// Removes a single workspace entry from the instance override map without cloning when absent.
export function pruneWorkspaceInstanceOverride(
  overrides: Record<string, string>,
  workspaceId: string,
): Record<string, string> {
  if (!(workspaceId in overrides)) return overrides;
  const next = { ...overrides };
  delete next[workspaceId];
  return next;
}

// Removes all `<workspaceId>:*` scoped override entries without cloning when none exist.
export function pruneScopedWorkspaceOverrides<T>(
  overrides: Record<string, T>,
  workspaceId: string,
): Record<string, T> {
  const prefix = `${workspaceId}:`;
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (key.startsWith(prefix)) {
      changed = true;
    } else {
      next[key] = value;
    }
  }
  return changed ? next : overrides;
}

// Creates a bounded LRU cache tracking each workspace's last observed persisted defaults tuple.
export function createPersistedWorkspaceDefaultsCache(): LRUCache<
  string,
  PersistedWorkspaceDefaultsTuple
> {
  return new LRUCache<string, PersistedWorkspaceDefaultsTuple>({
    max: MAX_TRACKED_PERSISTED_WORKSPACES,
  });
}

// Updates a bounded per-workspace LRU snapshot cache and reports changed persisted preset fields across switches.
export function reconcilePersistedWorkspaceDefaults(
  cache: LRUCache<string, PersistedWorkspaceDefaultsTuple>,
  nextTuple: PersistedWorkspaceDefaultsTuple,
): WorkspaceDefaultsDiff {
  const prev = cache.get(nextTuple.workspaceId);
  cache.set(nextTuple.workspaceId, nextTuple);
  if (!prev) {
    return {
      instanceChanged: false,
      modelChanged: false,
      permissionChanged: false,
    };
  }
  return {
    instanceChanged: prev.defaultInstanceId !== nextTuple.defaultInstanceId,
    modelChanged: prev.defaultModelId !== nextTuple.defaultModelId,
    permissionChanged:
      prev.defaultPermissionMode !== nextTuple.defaultPermissionMode,
  };
}

// Serializes one workspace preset update under `mutex`, invalidates workspaces on success, or rolls back on failure.
export function persistWorkspacePresetSerialized(params: {
  mutex: Mutex;
  workspaceId: string;
  defaultInstanceId: string;
  defaultModelId: string | null;
  defaultPermissionMode: PermissionMode;
  onSuccess: () => Promise<unknown> | unknown;
  onFailureRollback?: () => void;
}): Promise<boolean> {
  return persistWorkspaceDefaultsSerialized(params);
}

// Applies an optimistic scoped override and returns a sequence-guarded rollback closure.
function updateScopedOverrideWithRollback<T>(params: {
  seqRef: { current: Record<string, number> };
  seqKey: string;
  scopeKey: string;
  currentMap: Record<string, T>;
  nextValue: T;
  setter: React.Dispatch<React.SetStateAction<Record<string, T>>>;
}): () => void {
  const { seqRef, seqKey, scopeKey, currentMap, nextValue, setter } = params;
  const seq = (seqRef.current[seqKey] ?? 0) + 1;
  seqRef.current[seqKey] = seq;
  const hadPrev = scopeKey in currentMap;
  const prevValue = currentMap[scopeKey];
  setter((prev) => ({ ...prev, [scopeKey]: nextValue }));
  return () => {
    if (seqRef.current[seqKey] !== seq) return;
    setter((prev) => {
      const next = { ...prev };
      if (hadPrev) {
        next[scopeKey] = prevValue;
      } else {
        delete next[scopeKey];
      }
      return next;
    });
  };
}

// Builds the Home provider instance switcher options and selection handler.
function buildHomeProviderSwitcher(params: {
  activeInstanceId: string;
  activeWorkspace: Workspace | null;
  busy: boolean;
  enabledInstances: EnabledProviderEntries;
  persistWorkspacePreset: (
    patch: {
      instanceId?: string;
      modelId?: string | null;
      permissionMode?: PermissionMode;
    },
    onFailureRollback?: () => void,
  ) => void;
  selectDefaultInstance: (instanceId: string) => Promise<void>;
  setWorkspaceInstanceOverrides: React.Dispatch<
    React.SetStateAction<Record<string, string>>
  >;
  t: HomeTranslator;
}): ProviderInstanceSwitchControl {
  const {
    activeInstanceId,
    activeWorkspace,
    busy,
    enabledInstances,
    persistWorkspacePreset,
    selectDefaultInstance,
    setWorkspaceInstanceOverrides,
    t,
  } = params;
  const allEnabled = enabledInstances.map((entry) => entry.instance);
  return {
    currentInstanceId: activeInstanceId,
    options: enabledInstances.map((entry) => {
      const display = resolveInstanceSwitcherLabel(
        entry.instance,
        allEnabled,
        t(entry.meta.shortNameKey),
      );
      return {
        instanceId: entry.instance.id,
        displayName: entry.instance.displayName.trim() || display.label,
        provider: t(entry.meta.shortNameKey),
        providerKind: entry.instance.providerKind,
        accentColor: entry.instance.accentColor,
        dotClass: readinessBadgeSpec(entry.readiness.kind).dotClass,
        defaultModelId: entry.instance.lastModelId,
      };
    }),
    disabled: busy,
    onSelectInstance: (option) => {
      if (activeWorkspace) {
        setWorkspaceInstanceOverrides((prev) => ({
          ...prev,
          [activeWorkspace.id]: option.instanceId,
        }));
        persistWorkspacePreset({
          instanceId: option.instanceId,
          modelId: option.defaultModelId ?? null,
        });
      } else {
        void selectDefaultInstance(option.instanceId);
      }
    },
  };
}

// Resolves effective provider instance, permission mode, model, and reasoning effort for a workspace.
function resolveWorkspaceExecutionDefaults(params: {
  activeWorkspace: Workspace | null;
  activeInstance: ActiveProviderEntry;
  enabledInstances: EnabledProviderEntries;
  settings: ReturnType<typeof useSettingsStore.getState>["settings"];
  workspaceInstanceOverrides: Record<string, string>;
  permissionOverrides: Record<string, PermissionMode>;
  modelOverrides: Record<string, string | null>;
  reasoningOverrides: Record<string, string | null>;
}) {
  const {
    activeWorkspace,
    activeInstance,
    enabledInstances,
    settings,
    workspaceInstanceOverrides,
    permissionOverrides,
    modelOverrides,
    reasoningOverrides,
  } = params;
  const activeWorkspaceKey = activeWorkspace?.id ?? "";
  const enabledInstanceIds = new Set(
    enabledInstances.map((entry) => entry.instance.id),
  );
  const baselinePreset = activeWorkspace
    ? resolveWorkspaceQuickThreadOptions({
        workspace: activeWorkspace,
        fallbackInstanceId: activeInstance.instance.id,
        enabledInstanceIds,
        settings,
      })
    : null;
  const preferredId =
    workspaceInstanceOverrides[activeWorkspaceKey] ??
    baselinePreset?.instanceId ??
    null;
  const resolvedActiveInstance =
    (preferredId
      ? enabledInstances.find((entry) => entry.instance.id === preferredId)
      : undefined) ?? activeInstance;
  const activeInstanceId = resolvedActiveInstance.instance.id;
  const overrideScopeKey = buildWorkspaceInstanceScopeKey(
    activeWorkspaceKey,
    activeInstanceId,
  );
  const seed = resolveProviderSeedExecutionSettings(settings, activeInstanceId);
  const useBaselineForInstance =
    baselinePreset !== null && baselinePreset.instanceId === activeInstanceId;
  return {
    resolvedActiveInstance,
    activeInstanceId,
    overrideScopeKey,
    selectedPermissionMode:
      permissionOverrides[overrideScopeKey] ??
      (useBaselineForInstance ? baselinePreset.permissionMode : undefined) ??
      seed.permissionMode,
    selectedModelId:
      overrideScopeKey in modelOverrides
        ? (modelOverrides[overrideScopeKey] ?? null)
        : useBaselineForInstance && baselinePreset.modelId
          ? baselinePreset.modelId
          : seed.modelId,
    selectedReasoningEffort:
      overrideScopeKey in reasoningOverrides
        ? (reasoningOverrides[overrideScopeKey] ?? null)
        : ((useBaselineForInstance
            ? baselinePreset.reasoningEffort
            : undefined) ??
          settings.workspaceReasoningEfforts?.[overrideScopeKey] ??
          seed.reasoningEffort),
  };
}

// Persists workspace-scoped default instance, model, and permission presets in strict FIFO order.
function usePersistWorkspacePreset(params: {
  activeWorkspace: Workspace | null;
  hostActionsAvailable: boolean;
  activeInstanceId: string;
  selectedModelId: string | null;
  selectedPermissionMode: PermissionMode;
}) {
  const {
    activeWorkspace,
    hostActionsAvailable,
    activeInstanceId,
    selectedModelId,
    selectedPermissionMode,
  } = params;
  const queryClient = useQueryClient();
  const persistMutexRef = useRef<Mutex>(new Mutex());

  return useCallback(
    (
      patch: {
        instanceId?: string;
        modelId?: string | null;
        permissionMode?: PermissionMode;
      },
      onFailureRollback?: () => void,
    ) => {
      if (!activeWorkspace || !hostActionsAvailable) return;
      void persistWorkspacePresetSerialized({
        mutex: persistMutexRef.current,
        workspaceId: activeWorkspace.id,
        defaultInstanceId: patch.instanceId ?? activeInstanceId,
        defaultModelId:
          patch.modelId !== undefined ? patch.modelId : selectedModelId,
        defaultPermissionMode: patch.permissionMode ?? selectedPermissionMode,
        onSuccess: () =>
          queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
        onFailureRollback,
      });
    },
    [
      activeInstanceId,
      activeWorkspace,
      hostActionsAvailable,
      queryClient,
      selectedModelId,
      selectedPermissionMode,
    ],
  );
}

// Clears local workspace overrides when persisted `activeWorkspace.default*` presets change externally,
// even when modified while another workspace was active.
function useSyncPersistedWorkspaceOverrides(params: {
  activeWorkspace: Workspace | null;
  setWorkspaceInstanceOverrides: React.Dispatch<
    React.SetStateAction<Record<string, string>>
  >;
  setModelOverrides: React.Dispatch<
    React.SetStateAction<Record<string, string | null>>
  >;
  setPermissionOverrides: React.Dispatch<
    React.SetStateAction<Record<string, PermissionMode>>
  >;
}): void {
  const {
    activeWorkspace,
    setWorkspaceInstanceOverrides,
    setModelOverrides,
    setPermissionOverrides,
  } = params;
  const prevByWorkspaceRef = useRef<LRUCache<
    string,
    PersistedWorkspaceDefaultsTuple
  > | null>(null);

  useEffect(() => {
    if (!activeWorkspace) return;
    prevByWorkspaceRef.current ??= createPersistedWorkspaceDefaultsCache();
    const nextTuple: PersistedWorkspaceDefaultsTuple = {
      workspaceId: activeWorkspace.id,
      defaultInstanceId: activeWorkspace.defaultInstanceId ?? null,
      defaultModelId: activeWorkspace.defaultModelId ?? null,
      defaultPermissionMode: activeWorkspace.defaultPermissionMode ?? null,
    };
    const { instanceChanged, modelChanged, permissionChanged } =
      reconcilePersistedWorkspaceDefaults(
        prevByWorkspaceRef.current,
        nextTuple,
      );
    if (instanceChanged) {
      setWorkspaceInstanceOverrides((current) =>
        pruneWorkspaceInstanceOverride(current, nextTuple.workspaceId),
      );
    }
    if (instanceChanged || modelChanged) {
      setModelOverrides((current) =>
        pruneScopedWorkspaceOverrides(current, nextTuple.workspaceId),
      );
    }
    if (instanceChanged || permissionChanged) {
      setPermissionOverrides((current) =>
        pruneScopedWorkspaceOverrides(current, nextTuple.workspaceId),
      );
    }
  }, [
    activeWorkspace,
    setModelOverrides,
    setPermissionOverrides,
    setWorkspaceInstanceOverrides,
  ]);
}

// Builds permission and execution mutation handlers with optimistic rollback and sticky persistence.
function buildHomePresetMutationHandlers(params: {
  activeWorkspace: Workspace | null;
  hostActionsAvailable: boolean;
  activeInstanceId: string;
  overrideScopeKey: string;
  selectedModelId: string | null;
  permissionOverrides: Record<string, PermissionMode>;
  modelOverrides: Record<string, string | null>;
  overrideSeqRef: React.MutableRefObject<Record<string, number>>;
  setPermissionOverrides: React.Dispatch<
    React.SetStateAction<Record<string, PermissionMode>>
  >;
  setModelOverrides: React.Dispatch<
    React.SetStateAction<Record<string, string | null>>
  >;
  setReasoningOverrides: React.Dispatch<
    React.SetStateAction<Record<string, string | null>>
  >;
  persistWorkspacePreset: ReturnType<typeof usePersistWorkspacePreset>;
}) {
  const {
    activeWorkspace,
    hostActionsAvailable,
    activeInstanceId,
    overrideScopeKey,
    selectedModelId,
    permissionOverrides,
    modelOverrides,
    overrideSeqRef,
    setPermissionOverrides,
    setModelOverrides,
    setReasoningOverrides,
    persistWorkspacePreset,
  } = params;
  return {
    handlePermissionModeChange: (nextMode: PermissionMode) => {
      const rollback = updateScopedOverrideWithRollback({
        seqRef: overrideSeqRef,
        seqKey: `perm:${overrideScopeKey}`,
        scopeKey: overrideScopeKey,
        currentMap: permissionOverrides,
        nextValue: nextMode,
        setter: setPermissionOverrides,
      });
      persistWorkspacePreset({ permissionMode: nextMode }, rollback);
      if (nextMode !== "full_access") {
        void useSettingsStore
          .getState()
          .setProviderExecutionDefaults(activeInstanceId, {
            lastPermissionMode: nextMode,
          });
      }
    },
    handleExecutionSettingsChange: (next: HomeExecutionOverride) => {
      setReasoningOverrides((prev) => ({
        ...prev,
        [overrideScopeKey]: next.reasoningEffort,
      }));
      if (activeWorkspace && hostActionsAvailable) {
        void useSettingsStore
          .getState()
          .setWorkspaceReasoningEffort(overrideScopeKey, next.reasoningEffort);
      }
      if (hostActionsAvailable) {
        void useSettingsStore
          .getState()
          .setProviderExecutionDefaults(activeInstanceId, {
            lastModelId: next.modelId,
            lastReasoningEffort: next.reasoningEffort,
          });
      }
      if (next.modelId === selectedModelId) return;
      const rollback = updateScopedOverrideWithRollback({
        seqRef: overrideSeqRef,
        seqKey: `model:${overrideScopeKey}`,
        scopeKey: overrideScopeKey,
        currentMap: modelOverrides,
        nextValue: next.modelId,
        setter: setModelOverrides,
      });
      persistWorkspacePreset({ modelId: next.modelId }, rollback);
    },
  };
}

// Manages workspace-scoped provider instance, model, reasoning, and permission overrides with SQLite persistence.
export function useHomeExecutionPresets(params: {
  activeWorkspace: Workspace | null;
  hostActionsAvailable: boolean;
  busy: boolean;
  t: HomeTranslator;
}) {
  const { activeWorkspace, hostActionsAvailable, busy, t } = params;
  const settings = useSettingsStore((state) => state.settings);
  const { enabledInstances, activeInstance, selectDefaultInstance } =
    useProviderInstances();
  const [permissionOverrides, setPermissionOverrides] = useState<
    Record<string, PermissionMode>
  >({});
  const [modelOverrides, setModelOverrides] = useState<
    Record<string, string | null>
  >({});
  const [reasoningOverrides, setReasoningOverrides] = useState<
    Record<string, string | null>
  >({});
  const [workspaceInstanceOverrides, setWorkspaceInstanceOverrides] = useState<
    Record<string, string>
  >({});
  const overrideSeqRef = useRef<Record<string, number>>({});

  useSyncPersistedWorkspaceOverrides({
    activeWorkspace,
    setWorkspaceInstanceOverrides,
    setModelOverrides,
    setPermissionOverrides,
  });
  const defaults = resolveWorkspaceExecutionDefaults({
    activeWorkspace,
    activeInstance,
    enabledInstances,
    settings,
    workspaceInstanceOverrides,
    permissionOverrides,
    modelOverrides,
    reasoningOverrides,
  });
  const persistWorkspacePreset = usePersistWorkspacePreset({
    activeWorkspace,
    hostActionsAvailable,
    activeInstanceId: defaults.activeInstanceId,
    selectedModelId: defaults.selectedModelId,
    selectedPermissionMode: defaults.selectedPermissionMode,
  });
  const activeProviderSettings = useMemo(
    () =>
      buildInstanceProviderSettings(defaults.resolvedActiveInstance.instance),
    [defaults.resolvedActiveInstance.instance],
  );
  const activeBadge = readinessBadgeSpec(
    defaults.resolvedActiveInstance.readiness.kind,
  );
  const activeShortName =
    defaults.resolvedActiveInstance.instance.displayName.trim() ||
    resolveInstanceSwitcherLabel(
      defaults.resolvedActiveInstance.instance,
      enabledInstances.map((entry) => entry.instance),
      t(defaults.resolvedActiveInstance.meta.shortNameKey),
    ).label;
  const providerSwitcher = useMemo(
    () =>
      buildHomeProviderSwitcher({
        activeInstanceId: defaults.activeInstanceId,
        activeWorkspace,
        busy,
        enabledInstances,
        persistWorkspacePreset,
        selectDefaultInstance,
        setWorkspaceInstanceOverrides,
        t,
      }),
    [
      defaults.activeInstanceId,
      activeWorkspace,
      busy,
      enabledInstances,
      persistWorkspacePreset,
      selectDefaultInstance,
      t,
    ],
  );
  const handlers = buildHomePresetMutationHandlers({
    activeWorkspace,
    hostActionsAvailable,
    activeInstanceId: defaults.activeInstanceId,
    overrideScopeKey: defaults.overrideScopeKey,
    selectedModelId: defaults.selectedModelId,
    permissionOverrides,
    modelOverrides,
    overrideSeqRef,
    setPermissionOverrides,
    setModelOverrides,
    setReasoningOverrides,
    persistWorkspacePreset,
  });

  return {
    ...defaults,
    activeProviderSettings,
    activeBadge,
    activeShortName,
    providerSwitcher,
    ...handlers,
  };
}
