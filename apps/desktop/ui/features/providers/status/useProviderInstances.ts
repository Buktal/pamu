/**
 * React Query hook coordinating multi-instance provider probing, capability baselines,
 * instance CRUD mutations, and native host actions across all 5 built-ins and generic ACP instances.
 */

import type {
  ProviderCapabilities,
  ProviderInstanceConfig,
} from "@pamu/contracts";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import { listProviders, probeProviderInstance } from "@/agent/client";
import {
  getInstanceExecutablePath,
  isDesktopHost,
  openProviderDocs,
  pickProviderExecutable,
  pickWorkspaceDirectory,
  subscribeProviderAuthChanged,
} from "@/agent/shell";
import {
  groupProviderInstances,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_UI_CATALOG,
  type ProviderUiMeta,
} from "@/features/providers/providerDescriptorUi";
import { resolveWorkspaceMainExecutionRoot } from "@/lib/executionRoot";
import { useSafeQueryClient } from "@/lib/queryClient";
import {
  appToast,
  PROVIDER_DESCRIPTIONS_QUERY_KEY,
  providerProbeQueryKey,
  type TerminalExecutionRootRef,
  useNavigationStore,
  useSettingsStore,
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/state";
import { resolveEffectiveCapabilities } from "./providerCapabilitiesModel";
import {
  CHECKING_READINESS,
  deriveProviderReadiness,
  hasAnyWorkbenchReadyInstance,
  type InstanceReadinessMap,
  type ProviderReadiness,
  resolveActiveInstanceId,
} from "./providerReadiness";

// Keeps probe snapshots warm across view switches; manual Re-check or config updates force fresh probes.
const PROBE_CACHE_STALE_MS = 60_000;

export interface ProviderInstanceState {
  instance: ProviderInstanceConfig;
  meta: ProviderUiMeta;
  configuredPath: string | null;
  readiness: ProviderReadiness;
  capabilities: ProviderCapabilities;
  capabilitiesNegotiated: boolean;
  isProbing: boolean;
  isDefault: boolean;
}

// Computes a deterministic non-secret cache fingerprint for an instance's connection configuration.
function computeInstanceProbeFingerprint(
  instance: ProviderInstanceConfig,
): string {
  const { config } = instance;
  const envSig = instance.environment
    .map(
      (entry) =>
        `${entry.name}:${entry.sensitive ? (entry.secretRef ?? "") : (entry.value ?? "")}`,
    )
    .join(";");
  switch (config.providerKind) {
    case "claude":
      return `claude|${config.binaryPath ?? ""}|${config.homePath ?? ""}|${envSig}`;
    case "codex":
      return `codex|${config.binaryPath ?? ""}|${config.homePath ?? ""}|${config.shadowHomePath ?? ""}|${envSig}`;
    case "antigravity":
      return `antigravity|${config.binaryPath ?? ""}|${config.authMethod}|${config.apiKeySecretRef ?? ""}|${config.gcpProject ?? ""}|${config.gcpLocation ?? ""}|${envSig}`;
    case "opencode":
      return `opencode|${config.binaryPath ?? ""}|${config.serverUrl ?? ""}|${config.serverPasswordSecretRef ?? ""}|${envSig}`;
    case "pi":
      return `pi|${config.binaryPath ?? ""}|${config.launchArgs ?? ""}|${envSig}`;
    case "acp":
      return `acp|${config.source}|${config.commandPath ?? ""}|${config.commandArgs.join("\0")}|${config.authMethodId ?? ""}|${envSig}`;
  }
}

// Derives one UI-ready provider instance snapshot from its config, probe result, and driver baseline.
function buildProviderInstanceState(params: {
  instance: ProviderInstanceConfig;
  query:
    | {
        data?: Awaited<ReturnType<typeof probeProviderInstance>>;
        error?: unknown;
        isFetching?: boolean;
      }
    | undefined;
  driverBaselines: Record<string, ProviderCapabilities>;
  defaultProviderInstanceId: string | null;
}): ProviderInstanceState {
  const { instance, query, driverBaselines, defaultProviderInstanceId } =
    params;
  const configuredPath = getInstanceExecutablePath(instance);
  const probeError =
    query?.error instanceof Error
      ? query.error.message
      : query?.error
        ? String(query.error)
        : null;
  const readiness = instance.enabled
    ? deriveProviderReadiness({
        status: query?.data,
        isFetching: Boolean(query?.isFetching),
        configuredPath,
        probeError,
      })
    : {
        ...CHECKING_READINESS,
        kind: "cli-unavailable" as const,
        errorReason: null,
      };
  const resolvedCaps = resolveEffectiveCapabilities({
    providerKind: instance.providerKind,
    negotiated: readiness.negotiatedCapabilities,
    providerBaseline: driverBaselines[instance.providerKind] ?? null,
  });
  return {
    instance,
    meta: PROVIDER_UI_CATALOG[instance.providerKind],
    configuredPath,
    readiness,
    capabilities: resolvedCaps.capabilities,
    capabilitiesNegotiated: resolvedCaps.isNegotiated,
    isProbing: Boolean(query?.isFetching),
    isDefault: defaultProviderInstanceId === instance.id,
  };
}

// Opens the native executable file picker and surfaces a toast on host failure.
async function browseProviderExecutable(): Promise<string | null> {
  try {
    return await pickProviderExecutable();
  } catch {
    appToast.errorKey("errors.pickExecutableFailed");
    return null;
  }
}

// Opens the native directory picker and surfaces a toast on host failure.
async function browseProviderDirectory(): Promise<string | null> {
  try {
    return await pickWorkspaceDirectory();
  } catch {
    appToast.errorKey("errors.pickWorkspaceFailed");
    return null;
  }
}

// Opens documentation for a provider driver and surfaces a toast on host failure.
async function openProviderDocsWithToast(driverId: string): Promise<void> {
  try {
    await openProviderDocs(driverId);
  } catch {
    appToast.errorKey("errors.openDocsFailed");
  }
}

// Coordinates provider description baselines, per-instance probes, auth-change invalidation, and recheck helpers.
function useProviderProbeSync(
  orderedConfigs: ProviderInstanceConfig[],
  hydrated: boolean,
  queryClient: ReturnType<typeof useSafeQueryClient>,
) {
  const descriptionsQuery = useQuery(
    {
      queryKey: PROVIDER_DESCRIPTIONS_QUERY_KEY,
      queryFn: listProviders,
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
      refetchOnWindowFocus: false,
    },
    queryClient,
  );

  const driverBaselines = useMemo(() => {
    const map: Record<string, ProviderCapabilities> = {};
    for (const desc of descriptionsQuery.data ?? []) {
      map[desc.id] = desc.capabilities;
    }
    return map;
  }, [descriptionsQuery.data]);

  const probeQueries = useQueries(
    {
      queries: orderedConfigs.map((instance) => {
        const fingerprint = computeInstanceProbeFingerprint(instance);
        return {
          queryKey: providerProbeQueryKey(instance.id, fingerprint),
          queryFn: () => probeProviderInstance(instance.id),
          enabled: hydrated && instance.enabled,
          staleTime: PROBE_CACHE_STALE_MS,
          refetchOnMount: false,
          refetchOnWindowFocus: false,
        };
      }),
    },
    queryClient,
  );

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void subscribeProviderAuthChanged((event) => {
      if (!active) return;
      void queryClient.invalidateQueries({
        queryKey: providerProbeQueryKey(event.instanceId),
      });
    }).then((dispose) => {
      if (active) {
        unlisten = dispose;
      } else {
        dispose();
      }
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [queryClient]);

  const recheckInstance = useCallback(
    async (instanceId: string) => {
      const index = orderedConfigs.findIndex((item) => item.id === instanceId);
      if (index >= 0 && probeQueries[index]) {
        await probeQueries[index].refetch();
      }
    },
    [orderedConfigs, probeQueries],
  );

  const recheckAll = useCallback(async () => {
    await Promise.all(
      orderedConfigs.map((instance, index) =>
        instance.enabled && probeQueries[index]
          ? probeQueries[index].refetch()
          : Promise.resolve(),
      ),
    );
  }, [orderedConfigs, probeQueries]);

  return { driverBaselines, probeQueries, recheckInstance, recheckAll };
}

// Derives grouped views, readiness lookup, active selection, and aggregate flags from instance states.
function deriveProviderCollectionView(
  instances: ProviderInstanceState[],
  orderedConfigs: ProviderInstanceConfig[],
  defaultProviderInstanceId: string | null,
) {
  const readinessMap: InstanceReadinessMap = {};
  for (const entry of instances) {
    readinessMap[entry.instance.id] = entry.readiness;
  }
  const enabledInstances = instances.filter((entry) => entry.instance.enabled);
  const grouped = {
    builtin: instances.filter((entry) => entry.instance.providerKind !== "acp"),
    acp: instances.filter((entry) => entry.instance.providerKind === "acp"),
  };
  const activeInstanceId = resolveActiveInstanceId(
    defaultProviderInstanceId,
    orderedConfigs,
    readinessMap,
  );
  const activeInstance =
    instances.find((entry) => entry.instance.id === activeInstanceId) ??
    enabledInstances[0] ??
    instances[0];
  return {
    readinessMap,
    enabledInstances,
    grouped,
    activeInstanceId,
    activeInstance,
    anyProbing: instances.some((entry) => entry.isProbing),
    anyCanEnterWorkbench: hasAnyWorkbenchReadyInstance(
      orderedConfigs,
      readinessMap,
    ),
  };
}

// Coordinates probing, grouping, capabilities, and CRUD across all configured Provider Instances.
export function useProviderInstances() {
  const queryClient = useSafeQueryClient();
  const hydrated = useSettingsStore((state) => state.hydrated);
  const providerInstancesRecord = useSettingsStore(
    (state) => state.settings.providerInstances,
  );
  const defaultProviderInstanceId = useSettingsStore(
    (state) => state.settings.defaultProviderInstanceId,
  );
  const setDefaultProviderInstance = useSettingsStore(
    (state) => state.setDefaultProviderInstance,
  );
  const createProviderInstance = useSettingsStore(
    (state) => state.createProviderInstance,
  );
  const updateProviderInstance = useSettingsStore(
    (state) => state.updateProviderInstance,
  );
  const deleteProviderInstance = useSettingsStore(
    (state) => state.deleteProviderInstance,
  );

  const groupedConfigs = useMemo(
    () => groupProviderInstances(Object.values(providerInstancesRecord)),
    [providerInstancesRecord],
  );
  const orderedConfigs = useMemo(
    () => [...groupedConfigs.builtin, ...groupedConfigs.acp],
    [groupedConfigs],
  );
  const { driverBaselines, probeQueries, recheckInstance, recheckAll } =
    useProviderProbeSync(orderedConfigs, hydrated, queryClient);

  const instances: ProviderInstanceState[] = useMemo(
    () =>
      orderedConfigs.map((instance, index) =>
        buildProviderInstanceState({
          instance,
          query: probeQueries[index],
          driverBaselines,
          defaultProviderInstanceId,
        }),
      ),
    [defaultProviderInstanceId, driverBaselines, orderedConfigs, probeQueries],
  );

  const collectionView = useMemo(
    () =>
      deriveProviderCollectionView(
        instances,
        orderedConfigs,
        defaultProviderInstanceId,
      ),
    [defaultProviderInstanceId, instances, orderedConfigs],
  );

  const selectDefaultInstance = useCallback(
    async (instanceId: string) => {
      await setDefaultProviderInstance(instanceId);
    },
    [setDefaultProviderInstance],
  );
  const toggleInstanceEnabled = useCallback(
    async (instanceId: string, enabled: boolean) => {
      return updateProviderInstance({ id: instanceId, enabled });
    },
    [updateProviderInstance],
  );

  return {
    instances,
    ...collectionView,
    orderedConfigs,
    instanceCount: orderedConfigs.length,
    atInstanceLimit: orderedConfigs.length >= MAX_PROVIDER_INSTANCES,
    hostActionsAvailable: isDesktopHost(),
    selectDefaultInstance,
    recheckInstance,
    recheckAll,
    createInstance: createProviderInstance,
    updateInstance: updateProviderInstance,
    deleteInstance: deleteProviderInstance,
    toggleInstanceEnabled,
    browseExecutable: browseProviderExecutable,
    browseDirectory: browseProviderDirectory,
    openDocs: openProviderDocsWithToast,
  };
}

// Resolves the main-directory terminal root preferring the active thread's workspace when present.
export function useProviderTerminalRoot(): TerminalExecutionRootRef | null {
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const { threads } = useThreadsQuery();
  const { workspaces } = useWorkspacesQuery();
  const preferredWorkspaceId =
    (activeThreadId
      ? threads.find((thread) => thread.id === activeThreadId)?.workspaceId
      : undefined) ?? activeWorkspaceId;
  return useMemo(
    () => resolveWorkspaceMainExecutionRoot(workspaces, preferredWorkspaceId),
    [preferredWorkspaceId, workspaces],
  );
}
