/**
 * Loads cached and passive in-band quota windows plus recent turn failure summaries via
 * `getRuntimeStatus` and `subscribeRuntimeQuotaUpdated`, keeping healthy-state views empty
 * and zero background polling.
 */
import type {
  ProviderRuntimeStatusItem,
  QuotaWindowSlot,
  RuntimeStatusSnapshot,
} from "@pamu/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { isDesktopHost } from "@/agent/shell";
import { getRuntimeStatus, subscribeRuntimeQuotaUpdated } from "@/agent/usage";
import { attachAsyncSubscription } from "@/lib/asyncSubscription";
import { useSafeQueryClient } from "@/lib/queryClient";
import { usageQueryKey } from "./queries";

const RUNTIME_STATUS_STALE_MS = 30_000;
const EMPTY_QUOTA_MAP: Readonly<Record<string, readonly QuotaWindowSlot[]>> =
  Object.freeze({});

// Subscribes to the shared runtime-status query cache and live quota-update event stream.
function useRuntimeStatusSnapshot(
  enabled: boolean,
): RuntimeStatusSnapshot | undefined {
  const queryClient = useSafeQueryClient();

  const query = useQuery(
    {
      queryKey: usageQueryKey({ kind: "runtime-status" }),
      queryFn: () => getRuntimeStatus(),
      enabled,
      staleTime: RUNTIME_STATUS_STALE_MS,
      retry: false,
      refetchOnWindowFocus: false,
    },
    queryClient,
  );

  // Merges throttled passive and manually refreshed quota updates into the shared query cache.
  useEffect(() => {
    if (!enabled) return;
    return attachAsyncSubscription(
      (isActive) =>
        subscribeRuntimeQuotaUpdated((event) => {
          if (!isActive()) return;
          let matched = false;
          queryClient.setQueryData<RuntimeStatusSnapshot>(
            usageQueryKey({ kind: "runtime-status" }),
            (prev) => {
              if (!prev) return prev;
              const instances = prev.instances.map((item) => {
                if (item.instanceId !== event.instanceId) return item;
                matched = true;
                return { ...item, quotaWindows: event.quotaWindows };
              });
              return matched ? { ...prev, instances } : prev;
            },
          );
          if (!matched) {
            void queryClient.invalidateQueries({
              queryKey: usageQueryKey({ kind: "runtime-status" }),
            });
          }
        }),
      {
        onError: () => {
          // Subscription registration failure degrades cleanly without disrupting instance settings.
        },
      },
    );
  }, [enabled, queryClient]);

  return query.data;
}

// Returns live cached quota windows and recent failure diagnostics for one selected instance.
export function useProviderRuntimeQuota(
  instanceId: string | null | undefined,
  options?: { enabled?: boolean },
): ProviderRuntimeStatusItem | null {
  const desktop = isDesktopHost();
  const enabled = desktop && Boolean(instanceId) && (options?.enabled ?? true);
  const snapshot = useRuntimeStatusSnapshot(enabled);

  if (!instanceId || !snapshot) return null;
  return (
    snapshot.instances.find((item) => item.instanceId === instanceId) ?? null
  );
}

// Returns a map of instanceId -> cached quota windows strictly for instances with non-empty data.
export function useProviderRuntimeQuotaMap(options?: {
  enabled?: boolean;
}): Readonly<Record<string, readonly QuotaWindowSlot[]>> {
  const desktop = isDesktopHost();
  const enabled = desktop && (options?.enabled ?? true);
  const snapshot = useRuntimeStatusSnapshot(enabled);

  return useMemo(() => {
    if (!snapshot) return EMPTY_QUOTA_MAP;
    let hasAny = false;
    const map: Record<string, readonly QuotaWindowSlot[]> = {};
    for (const item of snapshot.instances) {
      if (item.quotaWindows.length > 0) {
        map[item.instanceId] = item.quotaWindows;
        hasAny = true;
      }
    }
    return hasAny ? map : EMPTY_QUOTA_MAP;
  }, [snapshot]);
}
