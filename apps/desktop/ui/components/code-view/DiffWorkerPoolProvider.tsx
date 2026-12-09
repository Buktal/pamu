/**
 * Ref-counted singleton `@pierre/diffs` `WorkerPoolManager` provider powered by the `highlights`
 * WASM lexical engine. Allocates 2-6 Vite Web Workers, synchronizes Light/Dark theme changes dynamically
 * via `pool.setRenderOptions`, and terminates idle workers automatically after 30 seconds.
 */
import { WorkerPoolContext } from "@pierre/diffs/react";
import { WorkerPoolManager } from "@pierre/diffs/worker";
import DiffsWorker from "@pierre/diffs/worker/worker.js?worker";
import { type ReactNode, useSyncExternalStore } from "react";
import { readDocumentThemeMode } from "@/lib/theme";
import {
  CODE_VIEW_TOKENIZE_MAX_LINE_LENGTH,
  DIFF_WORKER_IDLE_TTL_MS,
  PREFERRED_CODE_HIGHLIGHTER,
  resolveCodeViewThemeName,
  resolveDiffWorkerPoolSize,
} from "./codeViewModel";
import { useDiffWorkerPoolReady } from "./useDiffWorkerPoolReady";

export { useDiffWorkerPoolReady };

interface SharedWorkerPoolEntry {
  readonly pool: WorkerPoolManager;
  readonly unsubscribeTheme: () => void;
  consumers: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

let sharedWorkerPool: SharedWorkerPoolEntry | undefined;

// Subscribes to Light/Dark root class changes on `documentElement` to update worker render options.
function subscribeDocumentThemeChanges(onChange: () => void): () => void {
  if (
    typeof document === "undefined" ||
    typeof MutationObserver === "undefined"
  ) {
    return () => {};
  }
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class"],
  });
  return () => observer.disconnect();
}

// Synchronizes the active document Light/Dark theme onto the shared worker pool when changed.
function applyWorkerPoolTheme(pool: WorkerPoolManager): void {
  const themeName = resolveCodeViewThemeName(readDocumentThemeMode());
  void (async () => {
    try {
      const current = pool.getDiffRenderOptions();
      if (current.theme === themeName) return;
      await pool.setRenderOptions({ ...current, theme: themeName });
    } catch {
      // Fall back cleanly if the pool is tearing down or workers are unavailable.
    }
  })();
}

// Instantiates the shared `WorkerPoolManager` configured with `highlights` and Vite worker factory.
function createSharedWorkerPool(poolSize: number): SharedWorkerPoolEntry {
  const themeName = resolveCodeViewThemeName(readDocumentThemeMode());
  const pool = new WorkerPoolManager(
    {
      workerFactory: () => new DiffsWorker(),
      poolSize,
      totalASTLRUCacheSize: 240,
    },
    {
      theme: themeName,
      preferredHighlighter: PREFERRED_CODE_HIGHLIGHTER,
      tokenizeMaxLineLength: CODE_VIEW_TOKENIZE_MAX_LINE_LENGTH,
      useTokenTransformer: true,
    },
  );
  return {
    pool,
    unsubscribeTheme: subscribeDocumentThemeChanges(() =>
      applyWorkerPoolTheme(pool),
    ),
    consumers: 0,
    idleTimer: undefined,
  };
}

// Acquires the singleton worker pool and cancels any pending idle teardown timer.
function acquireSharedWorkerPool(): SharedWorkerPoolEntry | undefined {
  if (typeof window === "undefined" || typeof Worker === "undefined") {
    return undefined;
  }
  if (!sharedWorkerPool) {
    sharedWorkerPool = createSharedWorkerPool(resolveDiffWorkerPoolSize());
  }
  const entry = sharedWorkerPool;
  if (entry.idleTimer !== undefined) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  entry.consumers += 1;
  return entry;
}

// Stable module-level external-store subscription managing ref-counted pool lifetime and 30s idle teardown.
function subscribeSharedWorkerPool(onStoreChange: () => void): () => void {
  const entry = acquireSharedWorkerPool();
  if (!entry) return () => {};
  onStoreChange();
  return () => {
    entry.consumers -= 1;
    if (entry.consumers > 0) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      entry.unsubscribeTheme();
      entry.pool.terminate();
      if (sharedWorkerPool === entry) {
        sharedWorkerPool = undefined;
      }
    }, DIFF_WORKER_IDLE_TTL_MS);
  };
}

// Reads the currently active shared `WorkerPoolManager` for `useSyncExternalStore`.
function getSharedWorkerPoolSnapshot(): WorkerPoolManager | undefined {
  return sharedWorkerPool?.pool;
}

// Subscribes the calling component to the ref-counted shared `@pierre/diffs` worker pool.
export function useDiffWorkerPool(): WorkerPoolManager | undefined {
  return useSyncExternalStore(
    subscribeSharedWorkerPool,
    getSharedWorkerPoolSnapshot,
    () => undefined,
  );
}

// Provides the shared ref-counted `@pierre/diffs` `WorkerPoolContext` to descendant `<CodeView>` instances.
export function DiffWorkerPoolProvider({ children }: { children?: ReactNode }) {
  const workerPool = useDiffWorkerPool();
  return (
    <WorkerPoolContext.Provider value={workerPool}>
      {children}
    </WorkerPoolContext.Provider>
  );
}
