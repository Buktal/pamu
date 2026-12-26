/**
 * Loads passive in-band quota windows and recent turn failure summaries for one agent instance
 * via `getRuntimeStatus` and `subscribeRuntimeQuotaUpdated`, keeping healthy-state views empty.
 */
import type {
  ProviderRuntimeStatusItem,
  RuntimeStatusSnapshot,
} from "@pamu/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { isDesktopHost } from "@/agent/shell";
import { getRuntimeStatus, subscribeRuntimeQuotaUpdated } from "@/agent/usage";
import { attachAsyncSubscription } from "@/lib/asyncSubscription";
import { useSafeQueryClient } from "@/lib/queryClient";
import { usageQueryKey } from "@/state";

const RUNTIME_STATUS_STALE_MS = 30_000;

// Returns live passive quota windows and recent failure diagnostics for the selected instance.
export function useProviderRuntimeQuota(
  instanceId: string,
): ProviderRuntimeStatusItem | null {
  const queryClient = useSafeQueryClient();
  const desktop = isDesktopHost();

  const query = useQuery(
    {
      queryKey: usageQueryKey({ kind: "runtime-status" }),
      queryFn: () => getRuntimeStatus(),
      enabled: desktop,
      staleTime: RUNTIME_STATUS_STALE_MS,
      retry: false,
      refetchOnWindowFocus: false,
    },
    queryClient,
  );

  // Merges throttled passive quota updates directly into the shared runtime-status query cache.
  useEffect(() => {
    if (!desktop) return;
    return attachAsyncSubscription(
      (isActive) =>
        subscribeRuntimeQuotaUpdated((event) => {
          if (!isActive()) return;
          queryClient.setQueryData<RuntimeStatusSnapshot>(
            usageQueryKey({ kind: "runtime-status" }),
            (prev) => {
              if (!prev) return prev;
              let matched = false;
              const instances = prev.instances.map((item) => {
                if (item.instanceId !== event.instanceId) return item;
                matched = true;
                return { ...item, quotaWindows: event.quotaWindows };
              });
              return matched ? { ...prev, instances } : prev;
            },
          );
        }),
      {
        onError: () => {
          // Subscription registration failure degrades cleanly without disrupting instance settings.
        },
      },
    );
  }, [desktop, queryClient]);

  if (!query.data) return null;
  return (
    query.data.instances.find((item) => item.instanceId === instanceId) ?? null
  );
}
