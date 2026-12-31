/**
 * Non-blocking, bounded-concurrency background prefetching of model catalogs for eligible
 * configured provider instances on application startup, synchronized with React Query.
 */

import type { QueryClient } from "@tanstack/react-query";
import { Semaphore } from "es-toolkit";
import { LRUCache } from "lru-cache";
import { useEffect, useRef } from "react";
import { useSafeQueryClient } from "@/lib/queryClient";
import {
  buildProviderCatalogKeyForInstance,
  prefetchProviderCatalog,
} from "@/state";
import type { ProviderInstanceState } from "./useProviderInstances";

/** Bounded worker concurrency for background startup model catalog prefetching. */
export const MAX_STARTUP_CATALOG_PREFETCH_CONCURRENCY = 4;

/** Explicit LRU bound on per-session attempted startup prefetch keys. */
export const MAX_STARTUP_PREFETCH_TRACKED_KEYS = 256;

export type StartupPrefetchCandidate = Pick<
  ProviderInstanceState,
  "instance" | "readiness" | "capabilities"
>;

// Returns whether a provider instance is enabled, installed, usable, and supports model catalog discovery.
export function isInstanceEligibleForStartupCatalogPrefetch(
  entry: StartupPrefetchCandidate,
): boolean {
  return (
    entry.instance.enabled &&
    entry.readiness.cliAvailable &&
    entry.readiness.canEnterWorkbench &&
    entry.capabilities.modelCatalog
  );
}

// Prefetches model catalogs concurrently for eligible instances with bounded concurrency and silent degradation.
export async function prefetchEligibleProviderCatalogs(params: {
  queryClient: QueryClient;
  instances: readonly StartupPrefetchCandidate[];
  workspacePath: string | null;
  maxConcurrency?: number;
  attemptedKeys?: LRUCache<string, true>;
  signal?: AbortSignal;
}): Promise<number> {
  const {
    queryClient,
    instances,
    workspacePath,
    maxConcurrency = MAX_STARTUP_CATALOG_PREFETCH_CONCURRENCY,
    attemptedKeys,
    signal,
  } = params;
  const seenInBatch = new Set<string>();
  const queue: Array<{
    entry: StartupPrefetchCandidate;
    serializedKey: string;
  }> = [];

  for (const entry of instances) {
    if (!isInstanceEligibleForStartupCatalogPrefetch(entry)) continue;
    const serializedKey = JSON.stringify(
      buildProviderCatalogKeyForInstance(entry.instance, workspacePath),
    );
    if (seenInBatch.has(serializedKey) || attemptedKeys?.has(serializedKey)) {
      continue;
    }
    seenInBatch.add(serializedKey);
    queue.push({ entry, serializedKey });
  }

  if (queue.length === 0) return 0;

  let startedCount = 0;
  const semaphore = new Semaphore(
    Math.max(1, Math.min(maxConcurrency, queue.length)),
  );

  await Promise.all(
    queue.map(async ({ entry, serializedKey }) => {
      await semaphore.acquire();
      try {
        if (signal?.aborted || attemptedKeys?.has(serializedKey)) return;
        attemptedKeys?.set(serializedKey, true);
        startedCount += 1;
        await prefetchProviderCatalog(queryClient, {
          instance: entry.instance,
          workspacePath,
        });
      } catch {
        // Startup background prefetch degrades silently without interrupting the user.
      } finally {
        semaphore.release();
      }
    }),
  );
  return startedCount;
}

// Triggers non-blocking background catalog prefetching once settings and workspaces are ready
// and eligible provider instances finish their initial readiness probes.
export function useStartupModelCatalogPrefetch(params: {
  instances: readonly StartupPrefetchCandidate[];
  hydrated: boolean;
  workspacesReady: boolean;
  workspacePath: string | null;
}): void {
  const { instances, hydrated, workspacesReady, workspacePath } = params;
  const queryClient = useSafeQueryClient();
  const attemptedKeysRef = useRef<LRUCache<string, true> | null>(null);

  useEffect(() => {
    if (!hydrated || !workspacesReady) return;
    attemptedKeysRef.current ??= new LRUCache<string, true>({
      max: MAX_STARTUP_PREFETCH_TRACKED_KEYS,
    });
    const controller = new AbortController();
    void prefetchEligibleProviderCatalogs({
      queryClient,
      instances,
      workspacePath,
      attemptedKeys: attemptedKeysRef.current,
      signal: controller.signal,
    });
    return () => controller.abort();
  }, [hydrated, instances, queryClient, workspacePath, workspacesReady]);
}
