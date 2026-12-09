/**
 * Automatically synchronizes live unsaved file buffer summaries (`UnsavedFileBufferSummary[]`)
 * from the per-workspace editor store into the desktop host exit and auto-update barriers.
 * Deduplicates unchanged snapshots across keystrokes and serializes async IPC calls so the
 * latest state always wins without out-of-order overwrites.
 */

import type { UnsavedFileBufferSummary } from "@pamu/contracts";
import { useEffect } from "react";
import type { StoreApi, UseBoundStore } from "zustand";
import { syncUnsavedBuffers } from "@/agent/shell";
import {
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorStoreState,
} from "../file-editor/fileEditorStore";

export interface UnsavedBuffersHostSyncOptions {
  editorStore?: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>;
  syncFn?: (files: UnsavedFileBufferSummary[]) => Promise<void>;
}

export interface UnsavedBuffersHostSyncHandle {
  flushNow: () => Promise<void>;
  dispose: () => void;
}

// Produces a deterministic structural key so repeated keystrokes in an already-dirty file do not re-trigger IPC.
export function serializeUnsavedSummariesKey(
  files: readonly UnsavedFileBufferSummary[],
): string {
  if (files.length === 0) return "";
  return files
    .map(
      (item) =>
        `${item.workspaceId}\0${item.executionRootKey ?? ""}\0${item.worktreePath ?? ""}\0${item.workspaceName ?? ""}\0${item.relativePath}\0${item.hasConflict ? 1 : 0}\0${item.missingOnDisk ? 1 : 0}`,
    )
    .join("\n");
}

// Subscribes to editor store transitions and pushes deduplicated unsaved-buffer summaries to the host in order.
export function createUnsavedBuffersHostSync(
  options: UnsavedBuffersHostSyncOptions = {},
): UnsavedBuffersHostSyncHandle {
  const editorStore = options.editorStore ?? useWorkspaceFileEditorStore;
  const syncFn = options.syncFn ?? syncUnsavedBuffers;

  let disposed = false;
  let lastQueuedKey: string | null = null;
  let pendingSnapshot: {
    key: string;
    files: UnsavedFileBufferSummary[];
  } | null = null;
  let activeDrain: Promise<void> | null = null;

  // Drains coalesced unsaved-buffer snapshots sequentially so stale IPC calls never overwrite newer state.
  const startDrain = (): Promise<void> => {
    if (activeDrain) return activeDrain;
    activeDrain = (async () => {
      while (!disposed && pendingSnapshot !== null) {
        const next = pendingSnapshot;
        pendingSnapshot = null;
        try {
          await syncFn(next.files);
        } catch {
          // Swallow transient host IPC errors; the next transition or explicit flush retries cleanly.
        }
      }
    })().finally(() => {
      activeDrain = null;
      if (!disposed && pendingSnapshot !== null) {
        void startDrain();
      }
    });
    return activeDrain;
  };

  // Enqueues a new host sync strictly when the structural summary set differs from the last queued state.
  const evaluateAndSchedule = (force = false): Promise<void> => {
    if (disposed) return Promise.resolve();
    const files = editorStore.getState().getUnsavedFileSummaries();
    const key = serializeUnsavedSummariesKey(files);
    if (!force && key === lastQueuedKey) {
      return activeDrain ?? Promise.resolve();
    }
    lastQueuedKey = key;
    pendingSnapshot = { key, files };
    return startDrain();
  };

  // Perform initial synchronization so host state matches current renderer state immediately on mount.
  void evaluateAndSchedule(true);

  const unsubscribe = editorStore.subscribe(() => {
    void evaluateAndSchedule(false);
  });

  return {
    // Waits for any in-flight or newly queued unsaved-buffer sync to complete.
    flushNow: async () => {
      if (disposed) return;
      await evaluateAndSchedule(false);
      while (activeDrain) {
        await activeDrain;
      }
    },
    // Unsubscribes from editor store updates and prevents further host sync dispatches.
    dispose: () => {
      disposed = true;
      pendingSnapshot = null;
      unsubscribe();
    },
  };
}

// Root React hook keeping the desktop host exit and auto-updater barriers synced with live dirty editor buffers.
export function useUnsavedBuffersHostSync(): void {
  useEffect(() => {
    const handle = createUnsavedBuffersHostSync();
    return () => {
      handle.dispose();
    };
  }, []);
}
