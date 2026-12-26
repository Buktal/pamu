/**
 * Direct bounded LRU detail loader for the Call Trace inspector.
 * Calls `getTurnItemDetail` without depending on `threadProjectionStore.activateThread`,
 * eliminating races when opening trace views for previously inactive threads.
 */

import { useCallback, useEffect, useState } from "react";
import { getTurnItemDetail } from "@/agent/client";
import type { TurnItemDetailEntry } from "@/agent/projection";
import { extractErrorMessage } from "@/i18n";

const MAX_CACHED_TRACE_DETAILS = 64;
const traceDetailCache = new Map<string, TurnItemDetailEntry>();

// Builds a stable cache key for one thread/turn/item detail payload.
function detailCacheKey(
  threadId: string,
  turnId: string,
  itemId: string,
): string {
  return `${threadId}:${turnId}:${itemId}`;
}

// Writes one cache entry while evicting oldest entries past `MAX_CACHED_TRACE_DETAILS`.
function writeCachedDetail(key: string, entry: TurnItemDetailEntry): void {
  if (traceDetailCache.has(key)) {
    traceDetailCache.delete(key);
  }
  traceDetailCache.set(key, entry);
  while (traceDetailCache.size > MAX_CACHED_TRACE_DETAILS) {
    const oldest = traceDetailCache.keys().next().value;
    if (oldest === undefined) break;
    traceDetailCache.delete(oldest);
  }
}

// Fetches and caches the full retained payload of one truncated trace step on demand.
export function useTraceItemDetail(
  threadId: string,
  turnId: string,
  itemId: string,
  hasMoreDetail: boolean,
): { entry: TurnItemDetailEntry | null; retry: () => void } {
  const key = detailCacheKey(threadId, turnId, itemId);
  const [entry, setEntry] = useState<TurnItemDetailEntry | null>(() =>
    hasMoreDetail ? (traceDetailCache.get(key) ?? null) : null,
  );
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    void retryNonce;
    if (!hasMoreDetail || !itemId) {
      setEntry(null);
      return;
    }
    const cached = traceDetailCache.get(key);
    if (cached && (cached.status === "loaded" || retryNonce === 0)) {
      setEntry(cached);
      if (cached.status === "loaded" || cached.status === "error") {
        return;
      }
    }

    let cancelled = false;
    const loadingEntry: TurnItemDetailEntry = {
      status: "loading",
      detail: null,
      error: null,
    };
    writeCachedDetail(key, loadingEntry);
    setEntry(loadingEntry);

    void getTurnItemDetail({ threadId, turnId, itemId })
      .then((detail) => {
        const loaded: TurnItemDetailEntry = {
          status: "loaded",
          detail,
          error: null,
        };
        writeCachedDetail(key, loaded);
        if (!cancelled) setEntry(loaded);
      })
      .catch((error) => {
        const failed: TurnItemDetailEntry = {
          status: "error",
          detail: null,
          error: extractErrorMessage(error),
        };
        writeCachedDetail(key, failed);
        if (!cancelled) setEntry(failed);
      });

    return () => {
      cancelled = true;
    };
  }, [hasMoreDetail, itemId, key, retryNonce, threadId, turnId]);

  const retry = useCallback(() => {
    traceDetailCache.delete(key);
    setRetryNonce((n) => n + 1);
  }, [key]);

  return { entry, retry };
}
