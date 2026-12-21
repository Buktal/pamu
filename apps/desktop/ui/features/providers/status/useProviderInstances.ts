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
  PROVIDER_DRIVER_CATALOG,
  type ProviderDriverMeta,
} from "@/features/providers/providerDrivers";
import { resolveWorkspaceMainExecutionRoot } from "@/lib/executionRoot";
import { useSafeQueryClient } from "@/lib/queryClient";
import {
  appToast,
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
  meta: ProviderDriverMeta;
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
  switch (config.driver) {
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

  const descriptionsQuery = useQuery(
    {
      queryKey: ["agent-provider-descriptions"] as const,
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
          queryKey: ["agent-probe-instance", instance.id, fingerprint] as const,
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

  const instances: ProviderInstanceState[] = useMemo(() => {
    return orderedConfigs.map((instance, index) => {
      const query = probeQueries[index];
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
        driver: instance.driver,
        negotiated: readiness.negotiatedCapabilities,
        driverBaseline: driverBaselines[instance.driver] ?? null,
      });
      return {
        instance,
        meta: PROVIDER_DRIVER_CATALOG[instance.driver],
        configuredPath,
        readiness,
        capabilities: resolvedCaps.capabilities,
        capabilitiesNegotiated: resolvedCaps.isNegotiated,
        isProbing: Boolean(query?.isFetching),
        isDefault: defaultProviderInstanceId === instance.id,
      };
    });
  }, [
    defaultProviderInstanceId,
    driverBaselines,
    orderedConfigs,
    probeQueries,
  ]);

  const readinessMap: InstanceReadinessMap = useMemo(() => {
    const map: InstanceReadinessMap = {};
    for (const entry of instances) {
      map[entry.instance.id] = entry.readiness;
    }
    return map;
  }, [instances]);

  const enabledInstances = useMemo(
    () => instances.filter((entry) => entry.instance.enabled),
    [instances],
  );

  const grouped = useMemo(
    () => ({
      builtin: instances.filter((entry) => entry.instance.driver !== "acp"),
      acp: instances.filter((entry) => entry.instance.driver === "acp"),
    }),
    [instances],
  );

  const activeInstanceId = useMemo(
    () =>
      resolveActiveInstanceId(
        defaultProviderInstanceId,
        orderedConfigs,
        readinessMap,
      ),
    [defaultProviderInstanceId, orderedConfigs, readinessMap],
  );

  const activeInstance = useMemo(
    () =>
      instances.find((entry) => entry.instance.id === activeInstanceId) ??
      enabledInstances[0] ??
      instances[0],
    [activeInstanceId, enabledInstances, instances],
  );

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void subscribeProviderAuthChanged((event) => {
      if (!active) return;
      void queryClient.invalidateQueries({
        queryKey: ["agent-probe-instance", event.instanceId],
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

  const browseExecutable = useCallback(async (): Promise<string | null> => {
    try {
      return await pickProviderExecutable();
    } catch {
      appToast.errorKey("errors.pickExecutableFailed");
      return null;
    }
  }, []);

  const browseDirectory = useCallback(async (): Promise<string | null> => {
    try {
      return await pickWorkspaceDirectory();
    } catch {
      appToast.errorKey("errors.pickWorkspaceFailed");
      return null;
    }
  }, []);

  const openDocs = useCallback(async (driverId: string) => {
    try {
      await openProviderDocs(driverId);
    } catch {
      appToast.errorKey("errors.openDocsFailed");
    }
  }, []);

  return {
    instances,
    enabledInstances,
    grouped,
    orderedConfigs,
    readinessMap,
    activeInstanceId,
    activeInstance,
    instanceCount: orderedConfigs.length,
    atInstanceLimit: orderedConfigs.length >= MAX_PROVIDER_INSTANCES,
    anyProbing: instances.some((entry) => entry.isProbing),
    anyCanEnterWorkbench: hasAnyWorkbenchReadyInstance(
      orderedConfigs,
      readinessMap,
    ),
    hostActionsAvailable: isDesktopHost(),
    selectDefaultInstance,
    recheckInstance,
    recheckAll,
    createInstance: createProviderInstance,
    updateInstance: updateProviderInstance,
    deleteInstance: deleteProviderInstance,
    toggleInstanceEnabled,
    browseExecutable,
    browseDirectory,
    openDocs,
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
