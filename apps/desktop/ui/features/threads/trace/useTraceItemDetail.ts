/**
 * Direct bounded LRU detail loader for the Call Trace inspector.
 * Calls `getTurnItemDetail` without depending on `threadProjectionStore.activateThread`,
 * eliminating races when opening trace views for previously inactive threads.
 */

import type { TurnItemDetail } from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import { useCallback, useEffect, useState } from "react";
import { getTurnItemDetail } from "@/agent/client";
import type { TurnItemDetailEntry } from "@/agent/projection";
import { extractErrorMessage } from "@/i18n";

const MAX_CACHED_TRACE_DETAILS = 64;
const traceDetailCache = new LRUCache<string, TurnItemDetailEntry>({
  max: MAX_CACHED_TRACE_DETAILS,
});
interface InFlightTraceDetail {
  promise: Promise<TurnItemDetail>;
  token: number;
}
const inFlightDetails = new Map<string, InFlightTraceDetail>();
let nextDetailToken = 0;

// Builds a collision-free cache key for one thread/turn/item detail payload.
function detailCacheKey(
  threadId: string,
  turnId: string,
  itemId: string,
): string {
  return `${threadId}\0${turnId}\0${itemId}`;
}

interface TraceDetailState {
  key: string;
  entry: TurnItemDetailEntry | null;
  retryNonce: number;
}

// Acquires or reuses a deduplicated in-flight trace-detail request, caching strictly terminal payloads.
function acquireInFlightTraceDetail(params: {
  key: string;
  inFlightKey: string;
  threadId: string;
  turnId: string;
  itemId: string;
  isTerminal: boolean;
}): InFlightTraceDetail {
  const existing = inFlightDetails.get(params.inFlightKey);
  if (existing) return existing;
  const token = ++nextDetailToken;
  const promise = getTurnItemDetail({
    threadId: params.threadId,
    turnId: params.turnId,
    itemId: params.itemId,
  });
  const entry: InFlightTraceDetail = { promise, token };
  inFlightDetails.set(params.inFlightKey, entry);
  promise
    .then((detail) => {
      if (inFlightDetails.get(params.inFlightKey)?.token !== token) return;
      if (params.isTerminal) {
        traceDetailCache.set(params.key, {
          status: "loaded",
          detail,
          error: null,
        });
      }
    })
    .catch((error) => {
      if (inFlightDetails.get(params.inFlightKey)?.token !== token) return;
      if (params.isTerminal) {
        traceDetailCache.set(params.key, {
          status: "error",
          detail: null,
          error: extractErrorMessage(error),
        });
      }
    })
    .finally(() => {
      if (inFlightDetails.get(params.inFlightKey)?.token === token) {
        inFlightDetails.delete(params.inFlightKey);
      }
    });
  return entry;
}

// Fetches and caches terminal step payloads with in-flight deduplication; live running steps bypass the cache.
export function useTraceItemDetail(
  threadId: string,
  turnId: string,
  itemId: string,
  hasMoreDetail: boolean,
  isTerminal = true,
): { entry: TurnItemDetailEntry | null; retry: () => void } {
  const key = detailCacheKey(threadId, turnId, itemId);
  const inFlightKey = isTerminal ? key : `${key}\0live`;
  const [state, setState] = useState<TraceDetailState>(() => ({
    key,
    entry:
      hasMoreDetail && isTerminal ? (traceDetailCache.get(key) ?? null) : null,
    retryNonce: 0,
  }));
  const retryNonce = state.key === key ? state.retryNonce : 0;

  useEffect(() => {
    if (!hasMoreDetail || !itemId) {
      setState({ key, entry: null, retryNonce: 0 });
      return;
    }
    if (isTerminal) {
      const cached = traceDetailCache.get(key);
      if (
        cached &&
        (cached.status === "loaded" ||
          (cached.status === "error" && retryNonce === 0))
      ) {
        setState({ key, entry: cached, retryNonce });
        return;
      }
    }
    let cancelled = false;
    const inFlight = acquireInFlightTraceDetail({
      key,
      inFlightKey,
      threadId,
      turnId,
      itemId,
      isTerminal,
    });
    setState({
      key,
      entry: { status: "loading", detail: null, error: null },
      retryNonce,
    });
    const settle = (next: TurnItemDetailEntry) => {
      if (!cancelled) {
        setState({ key, entry: next, retryNonce });
      }
    };
    inFlight.promise.then(
      (detail) => settle({ status: "loaded", detail, error: null }),
      (error) =>
        settle({
          status: "error",
          detail: null,
          error: extractErrorMessage(error),
        }),
    );
    return () => {
      cancelled = true;
    };
  }, [
    hasMoreDetail,
    inFlightKey,
    isTerminal,
    itemId,
    key,
    retryNonce,
    threadId,
    turnId,
  ]);

  const retry = useCallback(() => {
    traceDetailCache.delete(key);
    inFlightDetails.delete(inFlightKey);
    setState((prev) => ({
      key,
      entry: { status: "loading", detail: null, error: null },
      retryNonce: prev.key === key ? prev.retryNonce + 1 : 1,
    }));
  }, [inFlightKey, key]);

  const entry =
    state.key === key
      ? state.entry
      : hasMoreDetail && isTerminal
        ? (traceDetailCache.get(key) ?? null)
        : null;
  return { entry, retry };
}
