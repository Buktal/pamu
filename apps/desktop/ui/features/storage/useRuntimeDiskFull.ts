/**
 * React Query hook and live event bridge for runtime physical disk-full degradation (`DISK_FULL_EVENT`).
 * Surfaces a persistent banner when SQLite writes fail with `SQLITE_FULL` / `ENOSPC` and lets the user re-check space.
 */
import type { RuntimeDiskFullStatus } from "@pamu/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import {
  getDiskFullStatus,
  retryDiskSpaceCheck,
  subscribeDiskFull,
} from "@/agent/shell";

/** Shared React Query cache key for live runtime physical disk-full status. */
export const DISK_FULL_STATUS_QUERY_KEY = ["runtime-disk-full"] as const;

// Subscribes to live runtime physical disk-full degradation notices and exposes a space re-check action.
export function useRuntimeDiskFull() {
  const queryClient = useQueryClient();
  const [isRetrying, setIsRetrying] = useState(false);

  const query = useQuery<RuntimeDiskFullStatus>({
    queryKey: DISK_FULL_STATUS_QUERY_KEY,
    queryFn: getDiskFullStatus,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void subscribeDiskFull((nextStatus) => {
      if (active) {
        queryClient.setQueryData(DISK_FULL_STATUS_QUERY_KEY, nextStatus);
      }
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

  const retryCheck = useCallback(async () => {
    setIsRetrying(true);
    try {
      const updated = await retryDiskSpaceCheck();
      queryClient.setQueryData(DISK_FULL_STATUS_QUERY_KEY, updated);
      return updated;
    } finally {
      setIsRetrying(false);
    }
  }, [queryClient]);

  const status = query.data ?? null;
  return {
    status,
    isDiskFull: status?.diskFull ?? false,
    isRetrying,
    retryCheck,
  };
}
