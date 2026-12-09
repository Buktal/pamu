/**
 * React Query hook for live SQLite history storage quota status.
 * Keeps UI banners, settings cards, and composer gates synchronized with Rust runtime events.
 */

import type { StorageQuotaStatus } from "@pamu/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { getStorageQuota, subscribeStorageQuota } from "@/agent/client";

/** Shared React Query cache key for live local history storage quota metrics. */
export const STORAGE_QUOTA_QUERY_KEY = ["storage-quota"] as const;

// Subscribes to live SQLite storage quota updates and exposes derived warning/read-only flags.
export function useStorageQuota() {
  const queryClient = useQueryClient();

  const query = useQuery<StorageQuotaStatus>({
    queryKey: STORAGE_QUOTA_QUERY_KEY,
    queryFn: getStorageQuota,
    staleTime: 10_000,
    refetchOnWindowFocus: true,
  });

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void subscribeStorageQuota((nextStatus) => {
      if (active) {
        queryClient.setQueryData(STORAGE_QUOTA_QUERY_KEY, nextStatus);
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

  const refreshQuota = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: STORAGE_QUOTA_QUERY_KEY });
  }, [queryClient]);

  const status = query.data ?? null;
  const isReadOnly = status?.readOnly ?? false;
  const isWarning = status?.level === "warning";

  return {
    status,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isError: query.isError,
    isWarning,
    isReadOnly,
    refreshQuota,
  };
}
