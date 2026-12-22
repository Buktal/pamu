/**
 * Single source of truth for execution-root write-lease occupancy across Git stores and UI views.
 * Combines live active mutating execution roots (updated only when turns enter or leave active
 * mutating state, never during 60fps streaming deltas), backend Git status snapshots, and transient
 * write-lease mutation rejections so sibling worktrees in the same workspace never falsely block
 * each other's local Git actions.
 */

import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  type ActiveMutatingExecutionRoot,
  matchesActiveMutatingExecutionRoot,
  type ThreadProjectionStoreState,
  threadProjectionStore,
} from "@/agent/projection";
import type { ExecutionRootTarget } from "@/lib/executionRoot";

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
  syncActiveMutatingRoots: (
    activeRoots: Readonly<Record<string, ActiveMutatingExecutionRoot>>,
  ) => void;
  syncFromSnapshot: (snapshotBusy: boolean) => void;
  markMutationBlocked: (blocked: boolean) => void;
  resetWorkspaceSnapshot: () => void;
  dispose: () => void;
  reset: () => void;
}

export interface CreateWorkspaceWriteLeaseStoreOptions {
  /** Optional projection store subscribed solely to active mutating execution-root transitions. */
  projectionStore?: StoreApi<
    Pick<ThreadProjectionStoreState, "activeMutatingExecutionRoots">
  > | null;
  /** Optional lazy reader used on `bindExecutionRoot` when live subscriptions are coordinated externally. */
  getActiveMutatingRoots?: () => Readonly<
    Record<string, ActiveMutatingExecutionRoot>
  >;
}

type ActiveMutatingRootsReader =
  | (() => Readonly<Record<string, ActiveMutatingExecutionRoot>>)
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
  readActiveMutatingRoots: ActiveMutatingRootsReader,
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
    const nextActiveTurn = readActiveMutatingRoots
      ? matchesActiveMutatingExecutionRoot(
          readActiveMutatingRoots(),
          executionRoot,
        )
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

// Builds active-root, snapshot, rejection-latch, and snapshot-reset sync actions for write-lease state.
function createLeaseSyncActions(
  set: StoreApi<WorkspaceWriteLeaseStoreState>["setState"],
  get: StoreApi<WorkspaceWriteLeaseStoreState>["getState"],
) {
  return {
    // Recomputes active mutating turn occupancy from the pre-normalized active mutating root set.
    syncActiveMutatingRoots: (
      activeRoots: Readonly<Record<string, ActiveMutatingExecutionRoot>>,
    ) => {
      const current = get();
      const nextActiveTurn = matchesActiveMutatingExecutionRoot(
        activeRoots,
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

// Creates a reactive write-lease store optionally subscribed to `activeMutatingExecutionRoots` changes.
export function createWorkspaceWriteLeaseStore(
  options: CreateWorkspaceWriteLeaseStoreOptions = {},
) {
  const projectionStore = options.projectionStore ?? null;
  const readActiveMutatingRoots: ActiveMutatingRootsReader =
    options.getActiveMutatingRoots ??
    (projectionStore
      ? () => projectionStore.getState().activeMutatingExecutionRoots
      : null);
  let unsubscribeProjections: (() => void) | null = null;

  const store = createStore<WorkspaceWriteLeaseStoreState>((set, get) => ({
    ...INITIAL_WRITE_LEASE_STATE,
    bindExecutionRoot: createBindExecutionRootAction(
      set,
      get,
      readActiveMutatingRoots,
    ),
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
      if (
        next.activeMutatingExecutionRoots !== prev.activeMutatingExecutionRoots
      ) {
        store
          .getState()
          .syncActiveMutatingRoots(next.activeMutatingExecutionRoots);
      }
    });
  }

  return store;
}

/** Singleton reactive write-lease store synced to live active mutating roots by `ShellLifecycleCoordinator`. */
export const workspaceWriteLeaseStore = createWorkspaceWriteLeaseStore({
  getActiveMutatingRoots: () =>
    threadProjectionStore.getState().activeMutatingExecutionRoots,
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
