/**
 * Tracks asynchronous startup readiness of a `@pierre/diffs` `WorkerPoolManager` without pulling
 * the Vite `?worker` bundle into leaf `<CodeView>` consumers and Bun SSR unit tests.
 */
import type { WorkerPoolManager } from "@pierre/diffs/worker";
import { useEffect, useState } from "react";

// Tracks asynchronous startup readiness of a `WorkerPoolManager` without blocking non-worker fallback.
export function useDiffWorkerPoolReady(
  workerPool: WorkerPoolManager | undefined,
): boolean {
  const [readyPool, setReadyPool] = useState<WorkerPoolManager>();
  const ready = workerPool
    ? readyPool === workerPool ||
      workerPool.isInitialized() ||
      !workerPool.isWorkingPool()
    : true;

  useEffect(() => {
    if (ready || !workerPool) return;
    let mounted = true;
    // Marks the worker pool ready once initialization settles if the component is still mounted.
    const finish = () => {
      if (mounted) setReadyPool(workerPool);
    };
    void workerPool.initialize().then(finish, finish);
    return () => {
      mounted = false;
    };
  }, [ready, workerPool]);

  return ready;
}
