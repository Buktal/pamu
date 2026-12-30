/**
 * Workspace-scoped execution preset state, cross-workspace persisted-default reconciliation,
 * FIFO-serialized `updateWorkspaceDefaults` persistence, and sequence-guarded optimistic rollback.
 */

import type { ModelInfo, PermissionMode, Workspace } from "@pamu/contracts";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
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
import type { ProviderInstanceSwitchControl } from "@/features/threads/composer";
import { WORKSPACES_QUERY_KEY } from "@/features/workspace/workspaceCommands";
import { computeInstanceEnvironmentFingerprint } from "@/lib/providerDescriptors";
import {
  appToast,
  type BoundedOverrideMap,
  type BoundedRollbackSequencer,
  buildWorkspaceInstanceScopeKey,
  clampGlobalSeedPermissionMode,
  createBoundedOverrideMap,
  createBoundedRollbackSequencer,
  MAX_TRACKED_PERSISTED_WORKSPACES,
  persistWorkspaceDefaultsSerialized,
  pruneBoundedOverrides,
  readCachedProviderModels,
  resolveWorkspaceExecutionPreset,
  setBoundedOverrideEntry,
  useProviderCatalogQuery,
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

// Applies an optimistic scoped override and returns a sequence-guarded rollback closure.
function updateScopedOverrideWithRollback<T>(params: {
  sequencer: BoundedRollbackSequencer;
  seqKey: string;
  scopeKey: string;
  currentMap: Record<string, T>;
  nextValue: T;
  setter: React.Dispatch<React.SetStateAction<BoundedOverrideMap<T>>>;
}): () => void {
  const { sequencer, seqKey, scopeKey, currentMap, nextValue, setter } = params;
  const seq = sequencer.next(seqKey);
  const hadPrev = scopeKey in currentMap;
  const prevValue = currentMap[scopeKey];
  setter((prev) => setBoundedOverrideEntry(prev, scopeKey, nextValue));
  return () => {
    if (!sequencer.isCurrent(seqKey, seq)) return;
    setter((prev) =>
      setBoundedOverrideEntry(prev, scopeKey, hadPrev ? prevValue : undefined),
    );
  };
}

// Builds the Home provider instance switcher options and selection handler.
function buildHomeProviderSwitcher(params: {
  activeInstanceId: string;
  activeWorkspace: Workspace | null;
  busy: boolean;
  enabledInstances: EnabledProviderEntries;
  settings: ReturnType<typeof useSettingsStore.getState>["settings"];
  queryClient: QueryClient;
  persistWorkspacePreset: (
    patch: {
      instanceId?: string;
      modelId?: string | null;
      permissionMode?: PermissionMode;
    },
    onFailureRollback?: () => void,
  ) => void;
  selectDefaultInstance: (instanceId: string) => Promise<void>;
  workspaceInstanceOverrides: Record<string, string>;
  sequencer: BoundedRollbackSequencer;
  setWorkspaceInstanceOverrides: React.Dispatch<
    React.SetStateAction<BoundedOverrideMap<string>>
  >;
  t: HomeTranslator;
}): ProviderInstanceSwitchControl {
  const {
    activeInstanceId,
    activeWorkspace,
    busy,
    enabledInstances,
    settings,
    queryClient,
    persistWorkspacePreset,
    selectDefaultInstance,
    workspaceInstanceOverrides,
    sequencer,
    setWorkspaceInstanceOverrides,
    t,
  } = params;
  const allEnabled = enabledInstances.map((entry) => entry.instance);
  const enabledInstanceIds = new Set(allEnabled.map((item) => item.id));
  return {
    currentInstanceId: activeInstanceId,
    options: enabledInstances.map((entry) => {
      const display = resolveInstanceSwitcherLabel(
        entry.instance,
        allEnabled,
        t(entry.meta.shortNameKey),
      );
      const preset = resolveWorkspaceExecutionPreset({
        workspace: activeWorkspace,
        fallbackInstanceId: entry.instance.id,
        enabledInstanceIds,
        targetInstanceId: entry.instance.id,
        settings,
        availableModels: readCachedProviderModels(
          queryClient,
          entry.instance,
          activeWorkspace?.path ?? null,
        ),
      });
      return {
        instanceId: entry.instance.id,
        displayName: entry.instance.displayName.trim() || display.label,
        provider: t(entry.meta.shortNameKey),
        providerKind: entry.instance.providerKind,
        accentColor: entry.instance.accentColor,
        dotClass: readinessBadgeSpec(entry.readiness.kind).dotClass,
        defaultModelId: preset.modelId,
        defaultReasoningEffort: preset.reasoningEffort,
      };
    }),
    disabled: busy,
    onSelectInstance: (option) => {
      if (activeWorkspace) {
        const rollback = updateScopedOverrideWithRollback({
          sequencer,
          seqKey: `instance:${activeWorkspace.id}`,
          scopeKey: activeWorkspace.id,
          currentMap: workspaceInstanceOverrides,
          nextValue: option.instanceId,
          setter: setWorkspaceInstanceOverrides,
        });
        persistWorkspacePreset(
          {
            instanceId: option.instanceId,
            modelId: option.defaultModelId ?? null,
          },
          rollback,
        );
      } else {
        void selectDefaultInstance(option.instanceId);
      }
    },
  };
}

// Resolves the target provider instance for a workspace before reading its cached model catalog.
function resolveTargetHomeInstance(params: {
  activeWorkspace: Workspace | null;
  activeInstance: ActiveProviderEntry;
  enabledInstances: EnabledProviderEntries;
  workspaceInstanceOverrides: Record<string, string>;
}): ActiveProviderEntry {
  const {
    activeWorkspace,
    activeInstance,
    enabledInstances,
    workspaceInstanceOverrides,
  } = params;
  const enabledInstanceIds = new Set(
    enabledInstances.map((entry) => entry.instance.id),
  );
  const overrideInstanceId =
    workspaceInstanceOverrides[activeWorkspace?.id ?? ""] ?? null;
  const preferredInstanceId = activeWorkspace?.defaultInstanceId ?? null;
  const baselineInstanceId =
    preferredInstanceId && enabledInstanceIds.has(preferredInstanceId)
      ? preferredInstanceId
      : activeInstance.instance.id;
  const targetInstanceId =
    overrideInstanceId && enabledInstanceIds.has(overrideInstanceId)
      ? overrideInstanceId
      : baselineInstanceId;
  return (
    enabledInstances.find((entry) => entry.instance.id === targetInstanceId) ??
    activeInstance
  );
}

// Resolves effective provider instance, permission mode, model, and reasoning effort for a workspace.
function resolveWorkspaceExecutionDefaults(params: {
  activeWorkspace: Workspace | null;
  activeInstance: ActiveProviderEntry;
  enabledInstances: EnabledProviderEntries;
  settings: ReturnType<typeof useSettingsStore.getState>["settings"];
  availableModels?: readonly ModelInfo[];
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
    availableModels,
    workspaceInstanceOverrides,
    permissionOverrides,
    modelOverrides,
    reasoningOverrides,
  } = params;
  const activeWorkspaceKey = activeWorkspace?.id ?? "";
  const enabledInstanceIds = new Set(
    enabledInstances.map((entry) => entry.instance.id),
  );
  const overrideInstanceId =
    workspaceInstanceOverrides[activeWorkspaceKey] ?? null;
  const resolvedPreset = resolveWorkspaceExecutionPreset({
    workspace: activeWorkspace,
    fallbackInstanceId: activeInstance.instance.id,
    enabledInstanceIds,
    targetInstanceId: overrideInstanceId,
    settings,
    availableModels,
  });
  const resolvedActiveInstance =
    enabledInstances.find(
      (entry) => entry.instance.id === resolvedPreset.instanceId,
    ) ?? activeInstance;
  const activeInstanceId = resolvedActiveInstance.instance.id;
  const overrideScopeKey = buildWorkspaceInstanceScopeKey(
    activeWorkspaceKey,
    activeInstanceId,
  );
  return {
    resolvedActiveInstance,
    activeInstanceId,
    overrideScopeKey,
    selectedPermissionMode:
      permissionOverrides[overrideScopeKey] ?? resolvedPreset.permissionMode,
    selectedModelId:
      overrideScopeKey in modelOverrides
        ? (modelOverrides[overrideScopeKey] ?? null)
        : resolvedPreset.modelId,
    selectedReasoningEffort:
      overrideScopeKey in reasoningOverrides
        ? (reasoningOverrides[overrideScopeKey] ?? null)
        : resolvedPreset.reasoningEffort,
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
      void persistWorkspaceDefaultsSerialized({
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
    React.SetStateAction<BoundedOverrideMap<string>>
  >;
  setModelOverrides: React.Dispatch<
    React.SetStateAction<BoundedOverrideMap<string | null>>
  >;
  setPermissionOverrides: React.Dispatch<
    React.SetStateAction<BoundedOverrideMap<PermissionMode>>
  >;
  setReasoningOverrides: React.Dispatch<
    React.SetStateAction<BoundedOverrideMap<string | null>>
  >;
}): void {
  const {
    activeWorkspace,
    setWorkspaceInstanceOverrides,
    setModelOverrides,
    setPermissionOverrides,
    setReasoningOverrides,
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
    const scopePrefix = `${nextTuple.workspaceId}:`;
    if (instanceChanged) {
      setWorkspaceInstanceOverrides((current) =>
        pruneBoundedOverrides(current, (key) => key === nextTuple.workspaceId),
      );
      setReasoningOverrides((current) =>
        pruneBoundedOverrides(current, (key) => key.startsWith(scopePrefix)),
      );
    }
    if (instanceChanged || modelChanged) {
      setModelOverrides((current) =>
        pruneBoundedOverrides(current, (key) => key.startsWith(scopePrefix)),
      );
    }
    if (instanceChanged || permissionChanged) {
      setPermissionOverrides((current) =>
        pruneBoundedOverrides(current, (key) => key.startsWith(scopePrefix)),
      );
    }
  }, [
    activeWorkspace,
    setModelOverrides,
    setPermissionOverrides,
    setReasoningOverrides,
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
  sequencer: BoundedRollbackSequencer;
  setPermissionOverrides: React.Dispatch<
    React.SetStateAction<BoundedOverrideMap<PermissionMode>>
  >;
  setModelOverrides: React.Dispatch<
    React.SetStateAction<BoundedOverrideMap<string | null>>
  >;
  setReasoningOverrides: React.Dispatch<
    React.SetStateAction<BoundedOverrideMap<string | null>>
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
    sequencer,
    setPermissionOverrides,
    setModelOverrides,
    setReasoningOverrides,
    persistWorkspacePreset,
  } = params;
  return {
    handlePermissionModeChange: (nextMode: PermissionMode) => {
      const rollback = updateScopedOverrideWithRollback({
        sequencer,
        seqKey: `perm:${overrideScopeKey}`,
        scopeKey: overrideScopeKey,
        currentMap: permissionOverrides,
        nextValue: nextMode,
        setter: setPermissionOverrides,
      });
      persistWorkspacePreset({ permissionMode: nextMode }, rollback);
      if (hostActionsAvailable) {
        void useSettingsStore
          .getState()
          .setProviderExecutionDefaults(activeInstanceId, {
            lastPermissionMode: clampGlobalSeedPermissionMode(nextMode),
          })
          .catch((error) => {
            appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
          });
      }
    },
    handleExecutionSettingsChange: (next: HomeExecutionOverride) => {
      setReasoningOverrides((prev) =>
        setBoundedOverrideEntry(prev, overrideScopeKey, next.reasoningEffort),
      );
      if (activeWorkspace && hostActionsAvailable) {
        void useSettingsStore
          .getState()
          .setWorkspaceReasoningEffort(overrideScopeKey, next.reasoningEffort)
          .catch((error) => {
            appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
          });
      }
      if (hostActionsAvailable) {
        void useSettingsStore
          .getState()
          .setProviderExecutionDefaults(activeInstanceId, {
            lastModelId: next.modelId,
            lastReasoningEffort: next.reasoningEffort,
          })
          .catch((error) => {
            appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
          });
      }
      if (next.modelId === selectedModelId) return;
      const rollback = updateScopedOverrideWithRollback({
        sequencer,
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

// Owns bounded optimistic override maps and rollback sequence tracking for Home presets.
function useHomeOverrideMaps() {
  const [permissionOverrides, setPermissionOverrides] = useState<
    BoundedOverrideMap<PermissionMode>
  >(createBoundedOverrideMap);
  const [modelOverrides, setModelOverrides] = useState<
    BoundedOverrideMap<string | null>
  >(createBoundedOverrideMap);
  const [reasoningOverrides, setReasoningOverrides] = useState<
    BoundedOverrideMap<string | null>
  >(createBoundedOverrideMap);
  const [workspaceInstanceOverrides, setWorkspaceInstanceOverrides] = useState<
    BoundedOverrideMap<string>
  >(createBoundedOverrideMap);
  const [rollbackSequencer] = useState<BoundedRollbackSequencer>(
    createBoundedRollbackSequencer,
  );
  return {
    permissionOverrides,
    setPermissionOverrides,
    modelOverrides,
    setModelOverrides,
    reasoningOverrides,
    setReasoningOverrides,
    workspaceInstanceOverrides,
    setWorkspaceInstanceOverrides,
    rollbackSequencer,
  };
}

// Passively subscribes to the shared React Query catalog entry so New Conversation
// immediately reconciles default models as soon as startup prefetching completes.
function useActiveInstanceCachedModels(
  targetInstance: ActiveProviderEntry["instance"],
  workspacePath: string | null,
  queryClient: QueryClient,
): readonly ModelInfo[] | undefined {
  const targetProviderSettings = useMemo(
    () => buildInstanceProviderSettings(targetInstance),
    [targetInstance],
  );
  const activeCatalog = useProviderCatalogQuery({
    settings: targetProviderSettings,
    workspacePath,
    environmentFingerprint: computeInstanceEnvironmentFingerprint(
      targetInstance.environment,
    ),
    enabled: false,
    allowNullWorkspace: true,
  });
  return activeCatalog.snapshot.models.length > 0
    ? activeCatalog.snapshot.models
    : readCachedProviderModels(queryClient, targetInstance, workspacePath);
}

// Derives display badge, short label, and launch settings for the active Home provider instance.
function resolveActiveProviderPresentation(
  resolvedActiveInstance: ActiveProviderEntry,
  enabledInstances: EnabledProviderEntries,
  t: HomeTranslator,
) {
  return {
    activeProviderSettings: buildInstanceProviderSettings(
      resolvedActiveInstance.instance,
    ),
    activeBadge: readinessBadgeSpec(resolvedActiveInstance.readiness.kind),
    activeShortName:
      resolvedActiveInstance.instance.displayName.trim() ||
      resolveInstanceSwitcherLabel(
        resolvedActiveInstance.instance,
        enabledInstances.map((entry) => entry.instance),
        t(resolvedActiveInstance.meta.shortNameKey),
      ).label,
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
  const queryClient = useQueryClient();
  const settings = useSettingsStore((state) => state.settings);
  const { enabledInstances, activeInstance, selectDefaultInstance } =
    useProviderInstances();
  const overrides = useHomeOverrideMaps();

  useSyncPersistedWorkspaceOverrides({
    activeWorkspace,
    setWorkspaceInstanceOverrides: overrides.setWorkspaceInstanceOverrides,
    setModelOverrides: overrides.setModelOverrides,
    setPermissionOverrides: overrides.setPermissionOverrides,
    setReasoningOverrides: overrides.setReasoningOverrides,
  });
  const targetActiveInstance = resolveTargetHomeInstance({
    activeWorkspace,
    activeInstance,
    enabledInstances,
    workspaceInstanceOverrides: overrides.workspaceInstanceOverrides.entries,
  });
  const activeAvailableModels = useActiveInstanceCachedModels(
    targetActiveInstance.instance,
    activeWorkspace?.path ?? null,
    queryClient,
  );
  const defaults = resolveWorkspaceExecutionDefaults({
    activeWorkspace,
    activeInstance,
    enabledInstances,
    settings,
    availableModels: activeAvailableModels,
    workspaceInstanceOverrides: overrides.workspaceInstanceOverrides.entries,
    permissionOverrides: overrides.permissionOverrides.entries,
    modelOverrides: overrides.modelOverrides.entries,
    reasoningOverrides: overrides.reasoningOverrides.entries,
  });
  const persistWorkspacePreset = usePersistWorkspacePreset({
    activeWorkspace,
    hostActionsAvailable,
    activeInstanceId: defaults.activeInstanceId,
    selectedModelId: defaults.selectedModelId,
    selectedPermissionMode: defaults.selectedPermissionMode,
  });
  const presentation = useMemo(
    () =>
      resolveActiveProviderPresentation(
        defaults.resolvedActiveInstance,
        enabledInstances,
        t,
      ),
    [defaults.resolvedActiveInstance, enabledInstances, t],
  );
  const providerSwitcher = useMemo(
    () =>
      buildHomeProviderSwitcher({
        activeInstanceId: defaults.activeInstanceId,
        activeWorkspace,
        busy,
        enabledInstances,
        settings,
        queryClient,
        persistWorkspacePreset,
        selectDefaultInstance,
        workspaceInstanceOverrides:
          overrides.workspaceInstanceOverrides.entries,
        sequencer: overrides.rollbackSequencer,
        setWorkspaceInstanceOverrides: overrides.setWorkspaceInstanceOverrides,
        t,
      }),
    [
      defaults.activeInstanceId,
      activeWorkspace,
      busy,
      enabledInstances,
      settings,
      queryClient,
      persistWorkspacePreset,
      selectDefaultInstance,
      overrides.workspaceInstanceOverrides.entries,
      overrides.rollbackSequencer,
      overrides.setWorkspaceInstanceOverrides,
      t,
    ],
  );
  const handlers = buildHomePresetMutationHandlers({
    activeWorkspace,
    hostActionsAvailable,
    activeInstanceId: defaults.activeInstanceId,
    overrideScopeKey: defaults.overrideScopeKey,
    selectedModelId: defaults.selectedModelId,
    permissionOverrides: overrides.permissionOverrides.entries,
    modelOverrides: overrides.modelOverrides.entries,
    sequencer: overrides.rollbackSequencer,
    setPermissionOverrides: overrides.setPermissionOverrides,
    setModelOverrides: overrides.setModelOverrides,
    setReasoningOverrides: overrides.setReasoningOverrides,
    persistWorkspacePreset,
  });

  return {
    ...defaults,
    ...presentation,
    providerSwitcher,
    ...handlers,
  };
}
