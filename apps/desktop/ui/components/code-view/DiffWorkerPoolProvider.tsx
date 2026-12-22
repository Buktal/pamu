/**
 * Ref-counted singleton `@pierre/diffs` `WorkerPoolManager` provider powered by the `highlights`
 * WASM lexical engine. Allocates 2-6 Vite Web Workers, synchronizes Light/Dark theme changes dynamically
 * via `pool.setRenderOptions`, and terminates idle workers automatically after 30 seconds.
 */
import { WorkerPoolContext } from "@pierre/diffs/react";
import type { ReactNode } from "react";
import { useDiffWorkerPool } from "./useDiffWorkerPool";
import { useDiffWorkerPoolReady } from "./useDiffWorkerPoolReady";

export { useDiffWorkerPool, useDiffWorkerPoolReady };

// Provides the shared ref-counted `@pierre/diffs` `WorkerPoolContext` to descendant `<CodeView>` instances.
export function DiffWorkerPoolProvider({ children }: { children?: ReactNode }) {
  const workerPool = useDiffWorkerPool();
  return (
    <WorkerPoolContext.Provider value={workerPool}>
      {children}
    </WorkerPoolContext.Provider>
  );
}
