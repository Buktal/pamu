/**
 * Single source of truth for execution-root write-lease occupancy across Git stores and UI views.
 * Combines live mutating Agent turn projections (matched strictly by physical execution root),
 * backend Git status snapshots, and transient write-lease mutation rejections so sibling worktrees
 * in the same workspace never falsely block each other's local Git actions.
 */

import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  type ThreadProjection,
  type ThreadProjectionStoreState,
  threadProjectionStore,
} from "@/agent/projection";
import type { ExecutionRootTarget } from "@/lib/executionRoot";
import { hasActiveMutatingTurnForExecutionRoot } from "./gitModel";

export interface WorkspaceWriteLeaseDataState {
  executionRoot: ExecutionRootTarget | null;
  activeMutatingTurn: boolean;
  snapshotWriteLeaseBusy: boolean;
  mutationWriteLeaseBlocked: boolean;
  writeLeaseBusy: boolean;
}

export interface WorkspaceWriteLeaseStoreState
  extends WorkspaceWriteLeaseDataState {
  bindExecutionRoot: (executionRoot: ExecutionRootTarget | null) => void;
  syncProjections: (
    projections: Readonly<Record<string, ThreadProjection>>,
  ) => void;
  syncFromSnapshot: (snapshotBusy: boolean) => void;
  markMutationBlocked: (blocked: boolean) => void;
  resetWorkspaceSnapshot: () => void;
  dispose: () => void;
  reset: () => void;
}

export interface CreateWorkspaceWriteLeaseStoreOptions {
  /** Optional projection store subscribed for live mutating-turn updates (omit in isolated unit tests). */
  projectionStore?: StoreApi<
    Pick<ThreadProjectionStoreState, "projections">
  > | null;
  /** Optional lazy reader used on `bindExecutionRoot` when live subscriptions are coordinated externally. */
  getProjections?: () => Readonly<Record<string, ThreadProjection>>;
}

type ProjectionsReader =
  | (() => Readonly<Record<string, ThreadProjection>>)
  | null;

const INITIAL_WRITE_LEASE_STATE: WorkspaceWriteLeaseDataState = {
  executionRoot: null,
  activeMutatingTurn: false,
  snapshotWriteLeaseBusy: false,
  mutationWriteLeaseBlocked: false,
  writeLeaseBusy: false,
};

// Derives the single effective write-lease busy flag from all three authoritative sources.
function computeBusy(state: {
  activeMutatingTurn: boolean;
  snapshotWriteLeaseBusy: boolean;
  mutationWriteLeaseBlocked: boolean;
}): boolean {
  return Boolean(
    state.activeMutatingTurn ||
      state.snapshotWriteLeaseBusy ||
      state.mutationWriteLeaseBlocked,
  );
}

// Builds the execution-root binding action that recomputes live turn occupancy for the exact directory.
function createBindExecutionRootAction(
  set: StoreApi<WorkspaceWriteLeaseStoreState>["setState"],
  get: StoreApi<WorkspaceWriteLeaseStoreState>["getState"],
  readProjections: ProjectionsReader,
): WorkspaceWriteLeaseStoreState["bindExecutionRoot"] {
  return (executionRoot) => {
    const current = get();
    const rootChanged =
      current.executionRoot?.rootKey !== executionRoot?.rootKey;
    const nextSnapshotBusy = rootChanged
      ? false
      : current.snapshotWriteLeaseBusy;
    const nextMutationBlocked = rootChanged
      ? false
      : current.mutationWriteLeaseBlocked;
    const nextActiveTurn = readProjections
      ? hasActiveMutatingTurnForExecutionRoot(readProjections(), executionRoot)
      : rootChanged
        ? false
        : current.activeMutatingTurn;
    const nextBusy = computeBusy({
      activeMutatingTurn: nextActiveTurn,
      snapshotWriteLeaseBusy: nextSnapshotBusy,
      mutationWriteLeaseBlocked: nextMutationBlocked,
    });

    if (
      !rootChanged &&
      current.executionRoot === executionRoot &&
      current.activeMutatingTurn === nextActiveTurn &&
      current.snapshotWriteLeaseBusy === nextSnapshotBusy &&
      current.mutationWriteLeaseBlocked === nextMutationBlocked &&
      current.writeLeaseBusy === nextBusy
    ) {
      return;
    }

    set({
      executionRoot,
      activeMutatingTurn: nextActiveTurn,
      snapshotWriteLeaseBusy: nextSnapshotBusy,
      mutationWriteLeaseBlocked: nextMutationBlocked,
      writeLeaseBusy: nextBusy,
    });
  };
}

// Builds projection, snapshot, rejection-latch, and snapshot-reset sync actions for write-lease state.
function createLeaseSyncActions(
  set: StoreApi<WorkspaceWriteLeaseStoreState>["setState"],
  get: StoreApi<WorkspaceWriteLeaseStoreState>["getState"],
) {
  return {
    // Recomputes active mutating turn occupancy from an explicit projection snapshot.
    syncProjections: (
      projections: Readonly<Record<string, ThreadProjection>>,
    ) => {
      const current = get();
      const nextActiveTurn = hasActiveMutatingTurnForExecutionRoot(
        projections,
        current.executionRoot,
      );
      // Clear stale mutation-blocked latch once an active mutating turn finishes.
      const nextMutationBlocked =
        current.activeMutatingTurn && !nextActiveTurn
          ? false
          : current.mutationWriteLeaseBlocked;
      const nextBusy = computeBusy({
        activeMutatingTurn: nextActiveTurn,
        snapshotWriteLeaseBusy: current.snapshotWriteLeaseBusy,
        mutationWriteLeaseBlocked: nextMutationBlocked,
      });
      if (
        current.activeMutatingTurn === nextActiveTurn &&
        current.mutationWriteLeaseBlocked === nextMutationBlocked &&
        current.writeLeaseBusy === nextBusy
      ) {
        return;
      }
      set({
        activeMutatingTurn: nextActiveTurn,
        mutationWriteLeaseBlocked: nextMutationBlocked,
        writeLeaseBusy: nextBusy,
      });
    },

    // Syncs backend Git status write-lease state, clearing stale rejection flags once host reports free.
    syncFromSnapshot: (snapshotBusy: boolean) => {
      const current = get();
      const nextMutationBlocked = snapshotBusy
        ? current.mutationWriteLeaseBlocked
        : false;
      const nextBusy = computeBusy({
        activeMutatingTurn: current.activeMutatingTurn,
        snapshotWriteLeaseBusy: snapshotBusy,
        mutationWriteLeaseBlocked: nextMutationBlocked,
      });
      if (
        current.snapshotWriteLeaseBusy === snapshotBusy &&
        current.mutationWriteLeaseBlocked === nextMutationBlocked &&
        current.writeLeaseBusy === nextBusy
      ) {
        return;
      }
      set({
        snapshotWriteLeaseBusy: snapshotBusy,
        mutationWriteLeaseBlocked: nextMutationBlocked,
        writeLeaseBusy: nextBusy,
      });
    },

    // Records or clears a transient host rejection caused by an active write lease.
    markMutationBlocked: (blocked: boolean) => {
      const current = get();
      const nextBusy = computeBusy({
        activeMutatingTurn: current.activeMutatingTurn,
        snapshotWriteLeaseBusy: current.snapshotWriteLeaseBusy,
        mutationWriteLeaseBlocked: blocked,
      });
      if (
        current.mutationWriteLeaseBlocked === blocked &&
        current.writeLeaseBusy === nextBusy
      ) {
        return;
      }
      set({
        mutationWriteLeaseBlocked: blocked,
        writeLeaseBusy: nextBusy,
      });
    },

    // Clears snapshot and mutation-rejection lease flags while preserving live turn tracking.
    resetWorkspaceSnapshot: () => {
      const current = get();
      const nextBusy = computeBusy({
        activeMutatingTurn: current.activeMutatingTurn,
        snapshotWriteLeaseBusy: false,
        mutationWriteLeaseBlocked: false,
      });
      if (
        !current.snapshotWriteLeaseBusy &&
        !current.mutationWriteLeaseBlocked &&
        current.writeLeaseBusy === nextBusy
      ) {
        return;
      }
      set({
        snapshotWriteLeaseBusy: false,
        mutationWriteLeaseBlocked: false,
        writeLeaseBusy: nextBusy,
      });
    },
  };
}

// Creates a reactive write-lease store optionally subscribed to `threadProjectionStore`.
export function createWorkspaceWriteLeaseStore(
  options: CreateWorkspaceWriteLeaseStoreOptions = {},
) {
  const projectionStore = options.projectionStore ?? null;
  const readProjections: ProjectionsReader =
    options.getProjections ??
    (projectionStore ? () => projectionStore.getState().projections : null);
  let unsubscribeProjections: (() => void) | null = null;

  const store = createStore<WorkspaceWriteLeaseStoreState>((set, get) => ({
    ...INITIAL_WRITE_LEASE_STATE,
    bindExecutionRoot: createBindExecutionRootAction(set, get, readProjections),
    ...createLeaseSyncActions(set, get),

    // Detaches the live projection subscription (primarily for test cleanup).
    dispose: () => {
      unsubscribeProjections?.();
      unsubscribeProjections = null;
    },

    // Resets all write-lease state cleanly without detaching the projection listener.
    reset: () => set({ ...INITIAL_WRITE_LEASE_STATE }),
  }));

  if (projectionStore) {
    unsubscribeProjections = projectionStore.subscribe((next, prev) => {
      if (next.projections !== prev.projections) {
        store.getState().syncProjections(next.projections);
      }
    });
  }

  return store;
}

/** Singleton reactive write-lease store synced to live Agent thread projections by `ShellLifecycleCoordinator`. */
export const workspaceWriteLeaseStore = createWorkspaceWriteLeaseStore({
  getProjections: () => threadProjectionStore.getState().projections,
});

// React selector hook bound to the shared singleton `workspaceWriteLeaseStore`.
export function useWorkspaceWriteLeaseStore<T>(
  selector: (state: WorkspaceWriteLeaseStoreState) => T,
): T {
  return useStore(workspaceWriteLeaseStore, selector);
}

// React hook returning the live derived write-lease occupancy flag for the active execution root.
export function useWriteLeaseBusy(): boolean {
  return useWorkspaceWriteLeaseStore((state) => state.writeLeaseBusy);
}

// React hook returning whether a recent Git mutation was rejected due to an active write lease.
export function useMutationWriteLeaseBlocked(): boolean {
  return useWorkspaceWriteLeaseStore(
    (state) => state.mutationWriteLeaseBlocked,
  );
}
