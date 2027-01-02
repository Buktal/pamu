/**
 * Per-execution-root integrated terminal drawer, multi-tab, and split-pane lifecycle store.
 * Persists only drawer height preference in WebView localStorage; never auto-opens or auto-spawns
 * PTYs on cold launch or blank workspace/worktree switches. All PTY mutations delegate via `agent/client.ts`.
 */

import type { TerminalSessionInfo } from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  clearTerminal,
  closeTerminal,
  createTerminal,
  listTerminals,
  restartTerminal,
  stopTerminal,
  writeTerminal,
} from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import type {
  TerminalCommandLaunchRequest,
  TerminalExecutionRootRef,
} from "@/state";
import { disposeTerminalHost } from "./terminalHostRegistry";
import {
  allocateNextTabLabel,
  applyCreatedTab,
  applyCreateFailure,
  applySplitCreatedTab,
  applyTabSelection,
  clampTerminalDrawerSize,
  classifyTerminalError,
  computeClosedTabTransition,
  DEFAULT_TERMINAL_DRAWER_SIZE,
  EMPTY_ROOT_TERMINAL_STATE,
  type ExecutionRootTerminalState,
  findTerminalOwningRootKey,
  formatShellDisplayName,
  getExecutionRootTerminalState,
  getVisibleTerminalPanes,
  isSliceEmptyAndIdle,
  MAX_TERMINAL_DRAWER_SIZE,
  MIN_TERMINAL_DRAWER_SIZE,
  omitRootsMatching,
  reconcileByRootAfterSync,
  reconcileSplitLayout,
  reconcileSyncedSlice,
  type TerminalInlineNotice,
  type TerminalSplitLayout,
  type TerminalSplitOrientation,
} from "./terminalStoreState";

export {
  allocateNextTabLabel,
  clampTerminalDrawerSize,
  classifyTerminalError,
  DEFAULT_TERMINAL_DRAWER_SIZE,
  type ExecutionRootTerminalState,
  formatShellDisplayName,
  getExecutionRootTerminalState,
  getVisibleTerminalPanes,
  MAX_TERMINAL_DRAWER_SIZE,
  MIN_TERMINAL_DRAWER_SIZE,
  reconcileSplitLayout,
  type TerminalExecutionRootRef,
  type TerminalInlineNotice,
  type TerminalSplitLayout,
  type TerminalSplitOrientation,
};

const TERMINAL_DRAWER_STORAGE_KEY = "pamu.terminalDrawerState.v1";
const MAX_TRACKED_SYNC_GEN_ROOTS = 256;

export interface TerminalStoreState {
  drawerOpen: boolean;
  drawerSize: number;
  commandTargetRoot: TerminalExecutionRootRef | null;
  byRoot: Record<string, ExecutionRootTerminalState>;
  setDrawerOpen: (open: boolean) => void;
  setDrawerSize: (size: number) => void;
  setCommandTargetRoot: (root: TerminalExecutionRootRef | null) => void;
  openDrawerForRoot: (target: TerminalExecutionRootRef | null) => Promise<void>;
  toggleDrawerForRoot: (
    target: TerminalExecutionRootRef | null,
  ) => Promise<void>;
  syncTerminalsForRoot: (
    target: Pick<
      TerminalExecutionRootRef,
      "workspaceId" | "worktreePath" | "rootKey"
    >,
  ) => Promise<TerminalSessionInfo[]>;
  createTab: (
    target: TerminalExecutionRootRef,
    options?: { label?: string },
  ) => Promise<TerminalSessionInfo | null>;
  adoptSession: (
    target: TerminalExecutionRootRef,
    session: TerminalSessionInfo,
    options?: { openDrawer?: boolean },
  ) => void;
  splitPane: (
    target: TerminalExecutionRootRef,
    orientation: TerminalSplitOrientation,
  ) => Promise<TerminalSessionInfo | null>;
  unsplitPanes: (rootKey: string) => void;
  selectTab: (rootKey: string, terminalId: string) => void;
  closeTab: (rootKey: string, terminalId: string) => Promise<void>;
  stopSession: (
    rootKey: string,
    terminalId: string,
  ) => Promise<TerminalSessionInfo | null>;
  restartSession: (
    rootKey: string,
    terminalId: string,
  ) => Promise<TerminalSessionInfo | null>;
  clearSession: (rootKey: string, terminalId: string) => Promise<void>;
  reportWriteError: (terminalId: string, error: unknown) => void;
  applySessionUpdate: (session: TerminalSessionInfo) => void;
  handleSessionClosed: (
    terminalId: string,
    activeRootKey?: string | null,
  ) => void;
  dismissNotice: (rootKey: string) => void;
  clearCreationError: (rootKey: string) => void;
  pruneExecutionRoot: (rootKey: string) => void;
  pruneWorkspaceRoots: (workspaceId: string) => void;
}

const PersistedTerminalDrawerSchema = z.object({
  drawerSize: z.number().optional(),
});

interface TerminalStoreContext {
  get: () => TerminalStoreState;
  set: StoreApi<TerminalStoreState>["setState"];
  updateRoot: (
    rootKey: string,
    updater: (
      current: ExecutionRootTerminalState,
    ) => ExecutionRootTerminalState,
  ) => void;
  setErrorNotice: (rootKey: string, error: unknown) => void;
  bumpSyncGen: (rootKey: string) => number;
  getSyncGen: (rootKey: string) => number;
  deleteSyncGen: (rootKey: string) => void;
  deleteWorkspaceSyncGens: (workspaceId: string) => void;
  closingTerminalIds: Set<string>;
}

// Updates one execution-root slice immutably without disturbing sibling worktrees or workspaces.
function createUpdateRoot(
  set: StoreApi<TerminalStoreState>["setState"],
): TerminalStoreContext["updateRoot"] {
  return (rootKey, updater) => {
    set((state) => {
      const current = state.byRoot[rootKey] ?? EMPTY_ROOT_TERMINAL_STATE;
      const nextSlice = updater(current);
      if (isSliceEmptyAndIdle(nextSlice)) {
        if (!(rootKey in state.byRoot)) return state;
        const nextByRoot = { ...state.byRoot };
        delete nextByRoot[rootKey];
        return { byRoot: nextByRoot };
      }
      return {
        byRoot: {
          ...state.byRoot,
          [rootKey]: nextSlice,
        },
      };
    });
  };
}

// Shared PTY spawn path enforcing per-execution-root & global caps for both normal tabs and split panes.
async function spawnTerminalSession(
  ctx: TerminalStoreContext,
  target: TerminalExecutionRootRef,
  options: {
    label?: string;
    splitOrientation?: TerminalSplitOrientation;
  },
): Promise<TerminalSessionInfo | null> {
  const { get, updateRoot } = ctx;
  const current = getExecutionRootTerminalState(get().byRoot, target.rootKey);
  if (current.creating) return null;
  updateRoot(target.rootKey, (slice) => ({
    ...slice,
    creating: true,
    notice: null,
    creationError: null,
  }));
  try {
    const latestTabs = getExecutionRootTerminalState(
      get().byRoot,
      target.rootKey,
    ).tabs;
    const requestedLabel = options.label?.trim();
    const label =
      requestedLabel ||
      allocateNextTabLabel(
        target.workspaceName ?? "terminal",
        latestTabs.map((tab) => tab.label),
      );
    const created = await createTerminal({
      workspaceId: target.workspaceId,
      worktreePath: target.worktreePath,
      cwd: null,
      shell: null,
      label,
      cols: null,
      rows: null,
    });
    // Advance sync generation so any in-flight `listTerminals` started before `createTab` cannot wipe the new tab.
    ctx.bumpSyncGen(target.rootKey);
    updateRoot(target.rootKey, (slice) =>
      options.splitOrientation
        ? applySplitCreatedTab(slice, created, options.splitOrientation)
        : applyCreatedTab(slice, created),
    );
    return created;
  } catch (error) {
    const classified = classifyTerminalError(error);
    updateRoot(target.rootKey, (slice) =>
      applyCreateFailure(slice, classified),
    );
    return null;
  }
}

// Builds drawer visibility, size persistence, command target, and read-only host sync actions.
function buildDrawerAndSyncActions(
  ctx: TerminalStoreContext,
): Pick<
  TerminalStoreState,
  | "setDrawerOpen"
  | "setDrawerSize"
  | "setCommandTargetRoot"
  | "openDrawerForRoot"
  | "toggleDrawerForRoot"
  | "syncTerminalsForRoot"
> {
  const { get, set } = ctx;
  return {
    // Explicitly opens or collapses the bottom terminal drawer without affecting PTYs.
    setDrawerOpen: (drawerOpen) =>
      set((state) => ({
        drawerOpen,
        commandTargetRoot: drawerOpen ? state.commandTargetRoot : null,
      })),

    // Clamps and persists the dragged bottom terminal drawer height percentage.
    setDrawerSize: (size) => {
      set({ drawerSize: clampTerminalDrawerSize(size) });
    },

    // Binds an explicit execution root override when launching a command outside the workspace stage.
    setCommandTargetRoot: (commandTargetRoot) => set({ commandTargetRoot }),

    // Opens the drawer for an execution root, syncing live host sessions and lazily spawning the first tab.
    openDrawerForRoot: async (target) => {
      set({ drawerOpen: true });
      if (!target) return;
      const synced = await get().syncTerminalsForRoot(target);
      // Abort lazy tab creation if the user collapsed the drawer while `syncTerminalsForRoot` was in flight.
      if (!get().drawerOpen) return;
      const latest = getExecutionRootTerminalState(
        get().byRoot,
        target.rootKey,
      );
      if (synced.length === 0 && latest.tabs.length === 0) {
        await get().createTab(target);
      }
    },

    // Toggles the bottom terminal drawer open or collapsed for the active execution root.
    toggleDrawerForRoot: async (target) => {
      if (get().drawerOpen) {
        get().setDrawerOpen(false);
        return;
      }
      await get().openDrawerForRoot(target);
    },

    // Pulls authoritative open terminal sessions for one execution root without auto-spawning.
    syncTerminalsForRoot: async (target) => {
      const expectedGen = ctx.bumpSyncGen(target.rootKey);
      try {
        const rawSessions = await listTerminals(
          target.workspaceId,
          target.worktreePath,
        );
        if (ctx.getSyncGen(target.rootKey) !== expectedGen) {
          return getExecutionRootTerminalState(get().byRoot, target.rootKey)
            .tabs;
        }
        const sessions = rawSessions.filter(
          (session) =>
            !ctx.closingTerminalIds.has(session.terminalId) &&
            buildExecutionRootKey(session.workspaceId, session.worktreePath) ===
              target.rootKey,
        );
        const liveIds = new Set(sessions.map((session) => session.terminalId));
        const previousTabs =
          get().byRoot[target.rootKey]?.tabs ?? EMPTY_ROOT_TERMINAL_STATE.tabs;
        for (const tab of previousTabs) {
          if (!liveIds.has(tab.terminalId)) {
            disposeTerminalHost(tab.terminalId);
          }
        }
        set((state) => {
          const current =
            state.byRoot[target.rootKey] ?? EMPTY_ROOT_TERMINAL_STATE;
          const reconciled = reconcileSyncedSlice(current, sessions);
          return {
            byRoot: reconcileByRootAfterSync(
              state.byRoot,
              target.rootKey,
              reconciled,
            ),
          };
        });
        return sessions;
      } catch {
        return getExecutionRootTerminalState(get().byRoot, target.rootKey).tabs;
      }
    },
  };
}

// Builds tab creation, split layout, selection, and host PTY mutation actions.
function buildSessionLifecycleActions(
  ctx: TerminalStoreContext,
): Pick<
  TerminalStoreState,
  | "createTab"
  | "adoptSession"
  | "splitPane"
  | "unsplitPanes"
  | "selectTab"
  | "closeTab"
  | "stopSession"
  | "restartSession"
  | "clearSession"
  | "reportWriteError"
> {
  const { get, set, updateRoot, setErrorNotice } = ctx;
  return {
    // Spawns a new stable-labeled terminal tab in `target` and surfaces structured error/retry feedback on failure.
    createTab: (target, options) =>
      spawnTerminalSession(ctx, target, { label: options?.label }),

    // Registers an already-spawned backend terminal session (e.g. Setup PTY) as the active tab for `target`.
    adoptSession: (target, session, options) => {
      ctx.bumpSyncGen(target.rootKey);
      updateRoot(target.rootKey, (slice) => applyCreatedTab(slice, session));
      if (options?.openDrawer !== false) {
        set({ commandTargetRoot: target, drawerOpen: true });
      }
    },

    // Spawns a new PTY within existing root/global quotas and displays it in a horizontal or vertical split pane.
    splitPane: (target, orientation) =>
      spawnTerminalSession(ctx, target, { splitOrientation: orientation }),

    // Collapses split view back to a single focused pane while keeping all terminal tabs running.
    unsplitPanes: (rootKey) => {
      updateRoot(rootKey, (slice) =>
        slice.splitLayout ? { ...slice, splitLayout: null } : slice,
      );
    },

    // Selects one open terminal tab within `rootKey` (focusing its split pane or swapping it in) and clears notices.
    selectTab: (rootKey, terminalId) => {
      updateRoot(rootKey, (slice) => applyTabSelection(slice, terminalId));
    },

    // Optimistically removes the tab from UI immediately and tracks PTY reclamation in the background.
    closeTab: async (rootKey, terminalId) => {
      if (ctx.closingTerminalIds.has(terminalId)) return;
      const prevSlice = get().byRoot[rootKey];
      const closedTab =
        prevSlice?.tabs.find((tab) => tab.terminalId === terminalId) ?? null;
      const closeGen = ctx.bumpSyncGen(rootKey);
      ctx.closingTerminalIds.add(terminalId);
      disposeTerminalHost(terminalId);
      get().handleSessionClosed(terminalId, rootKey);

      try {
        await closeTerminal(terminalId);
      } catch (error) {
        if (!hasCommandFailureCode(error, "terminal_not_found")) {
          // Restore the tab only when the root has not been pruned while the close was in flight.
          if (closedTab && ctx.getSyncGen(rootKey) >= closeGen) {
            updateRoot(rootKey, (slice) => applyCreatedTab(slice, closedTab));
          }
          setErrorNotice(rootKey, error);
        }
      } finally {
        ctx.closingTerminalIds.delete(terminalId);
      }
    },

    // Stops a running terminal session while keeping its tab and scrollback open.
    stopSession: async (rootKey, terminalId) => {
      try {
        const updated = await stopTerminal(terminalId);
        get().applySessionUpdate(updated);
        return updated;
      } catch (error) {
        setErrorNotice(rootKey, error);
        return null;
      }
    },

    // Restarts an existing terminal session in place and clears previous inline notices on success.
    restartSession: async (rootKey, terminalId) => {
      try {
        const updated = await restartTerminal(terminalId);
        updateRoot(rootKey, (slice) => ({
          ...slice,
          tabs: slice.tabs.map((tab) =>
            tab.terminalId === updated.terminalId ? updated : tab,
          ),
          notice: null,
        }));
        return updated;
      } catch (error) {
        setErrorNotice(rootKey, error);
        return null;
      }
    },

    // Clears the backend in-memory scrollback buffer for one terminal session.
    clearSession: async (rootKey, terminalId) => {
      try {
        await clearTerminal(terminalId);
      } catch (error) {
        setErrorNotice(rootKey, error);
      }
    },

    // Surfaces a viewport write failure (e.g. > 64 KiB paste rejection) on the terminal's owning execution root.
    reportWriteError: (terminalId, error) => {
      const owningRootKey = findTerminalOwningRootKey(get().byRoot, terminalId);
      if (!owningRootKey) return;
      setErrorNotice(owningRootKey, error);
    },
  };
}

// Builds stream-driven session update, closure, notice dismissal, pruning, and test reset actions.
function buildSessionStateActions(
  ctx: TerminalStoreContext,
): Pick<
  TerminalStoreState,
  | "applySessionUpdate"
  | "handleSessionClosed"
  | "dismissNotice"
  | "clearCreationError"
  | "pruneExecutionRoot"
  | "pruneWorkspaceRoots"
> {
  const { set, updateRoot } = ctx;
  return {
    // Applies a live session metadata update received from the terminal stream to its owning execution root.
    applySessionUpdate: (session) => {
      const rootKey = buildExecutionRootKey(
        session.workspaceId,
        session.worktreePath ?? null,
      );
      updateRoot(rootKey, (slice) => {
        if (!slice.tabs.some((tab) => tab.terminalId === session.terminalId)) {
          return slice;
        }
        return {
          ...slice,
          tabs: slice.tabs.map((tab) =>
            tab.terminalId === session.terminalId ? session : tab,
          ),
        };
      });
    },

    // Removes a closed terminal tab from its owning root, collapsing drawer only when that root is active.
    handleSessionClosed: (terminalId, activeRootKey) => {
      disposeTerminalHost(terminalId);
      const owningRootKey = findTerminalOwningRootKey(
        ctx.get().byRoot,
        terminalId,
      );
      if (!owningRootKey) return;
      ctx.bumpSyncGen(owningRootKey);
      set((state) => {
        const current = state.byRoot[owningRootKey];
        if (!current) return state;
        const transition = computeClosedTabTransition(current, terminalId);
        if (!transition) return state;
        const nextByRoot = { ...state.byRoot };
        if (isSliceEmptyAndIdle(transition.nextSlice)) {
          delete nextByRoot[owningRootKey];
        } else {
          nextByRoot[owningRootKey] = transition.nextSlice;
        }
        const shouldCollapse =
          transition.shouldCollapseDrawer &&
          (activeRootKey === undefined || activeRootKey === owningRootKey);
        return {
          drawerOpen: shouldCollapse ? false : state.drawerOpen,
          commandTargetRoot: shouldCollapse ? null : state.commandTargetRoot,
          byRoot: nextByRoot,
        };
      });
    },

    // Dismisses any visible inline notice for `rootKey`.
    dismissNotice: (rootKey) => {
      updateRoot(rootKey, (slice) => ({ ...slice, notice: null }));
    },

    // Clears the empty-root creation failure state for `rootKey`.
    clearCreationError: (rootKey) => {
      updateRoot(rootKey, (slice) => ({
        ...slice,
        creationError: null,
      }));
    },

    // Reclaims cached terminal slice state for a removed managed worktree execution root.
    pruneExecutionRoot: (rootKey) => {
      ctx.deleteSyncGen(rootKey);
      set((state) => {
        for (const tab of state.byRoot[rootKey]?.tabs ?? []) {
          disposeTerminalHost(tab.terminalId);
        }
        const nextByRoot = omitRootsMatching(
          state.byRoot,
          (key) => key === rootKey,
        );
        const clearTarget = state.commandTargetRoot?.rootKey === rootKey;
        if (!nextByRoot && !clearTarget) return state;
        return {
          ...(nextByRoot ? { byRoot: nextByRoot } : {}),
          ...(clearTarget ? { commandTargetRoot: null } : {}),
        };
      });
    },

    // Reclaims cached terminal slices (main and worktree roots) belonging to a deleted workspace.
    pruneWorkspaceRoots: (workspaceId) => {
      ctx.deleteWorkspaceSyncGens(workspaceId);
      const prefix = `${workspaceId}::`;
      set((state) => {
        for (const [key, slice] of Object.entries(state.byRoot)) {
          if (key.startsWith(prefix)) {
            for (const tab of slice.tabs) {
              disposeTerminalHost(tab.terminalId);
            }
          }
        }
        const nextByRoot = omitRootsMatching(state.byRoot, (key) =>
          key.startsWith(prefix),
        );
        const clearTarget =
          state.commandTargetRoot?.workspaceId === workspaceId;
        if (!nextByRoot && !clearTarget) return state;
        return {
          ...(nextByRoot ? { byRoot: nextByRoot } : {}),
          ...(clearTarget ? { commandTargetRoot: null } : {}),
        };
      });
    },
  };
}

// Validates persisted drawer size from localStorage while letting explicit test initial state win.
function mergePersistedTerminalDrawer(
  persisted: unknown,
  current: TerminalStoreState,
  initialDrawerSize: number | undefined,
): TerminalStoreState {
  if (initialDrawerSize !== undefined) return current;
  const parsed = PersistedTerminalDrawerSchema.safeParse(persisted);
  if (!parsed.success || parsed.data.drawerSize === undefined) {
    return current;
  }
  return {
    ...current,
    drawerSize: clampTerminalDrawerSize(parsed.data.drawerSize),
  };
}

// Builds a testable Zustand store backed by the shared desktop transport facade.
export function createTerminalStore(
  initialState?: Partial<
    Pick<TerminalStoreState, "drawerOpen" | "drawerSize" | "byRoot">
  >,
): UseBoundStore<StoreApi<TerminalStoreState>> {
  return create<TerminalStoreState>()(
    persist(
      (set, get) => {
        const updateRoot = createUpdateRoot(set);
        let nextSyncGen = 0;
        const syncGenByRoot = new LRUCache<string, number>({
          max: MAX_TRACKED_SYNC_GEN_ROOTS,
        });
        const bumpSyncGen = (rootKey: string): number => {
          const next = ++nextSyncGen;
          syncGenByRoot.set(rootKey, next);
          return next;
        };
        const getSyncGen = (rootKey: string): number =>
          syncGenByRoot.get(rootKey) ?? 0;
        const deleteSyncGen = (rootKey: string): void => {
          syncGenByRoot.delete(rootKey);
        };
        const deleteWorkspaceSyncGens = (workspaceId: string): void => {
          const prefix = `${workspaceId}::`;
          for (const key of [...syncGenByRoot.keys()]) {
            if (key.startsWith(prefix)) {
              syncGenByRoot.delete(key);
            }
          }
        };
        const closingTerminalIds = new Set<string>();
        const ctx: TerminalStoreContext = {
          get,
          set,
          updateRoot,
          setErrorNotice: (rootKey, error) => {
            updateRoot(rootKey, (slice) => ({
              ...slice,
              notice: classifyTerminalError(error),
            }));
          },
          bumpSyncGen,
          getSyncGen,
          deleteSyncGen,
          deleteWorkspaceSyncGens,
          closingTerminalIds,
        };
        return {
          drawerOpen: initialState?.drawerOpen ?? false,
          drawerSize:
            initialState?.drawerSize !== undefined
              ? clampTerminalDrawerSize(initialState.drawerSize)
              : DEFAULT_TERMINAL_DRAWER_SIZE,
          commandTargetRoot: null,
          byRoot: initialState?.byRoot ?? {},
          ...buildDrawerAndSyncActions(ctx),
          ...buildSessionLifecycleActions(ctx),
          ...buildSessionStateActions(ctx),
        };
      },
      {
        name: TERMINAL_DRAWER_STORAGE_KEY,
        storage: createJSONStorage(() => window.localStorage),
        partialize: (state) => ({ drawerSize: state.drawerSize }),
        merge: (persisted, current) =>
          mergePersistedTerminalDrawer(
            persisted,
            current,
            initialState?.drawerSize,
          ),
      },
    ),
  );
}

export const useTerminalStore = createTerminalStore();

// Opens the terminal drawer, aligns any explicit root override, spawns a labeled tab, and writes a command.
export async function dispatchPendingTerminalCommand(
  req: TerminalCommandLaunchRequest,
  store: Pick<
    TerminalStoreState,
    "setDrawerOpen" | "createTab" | "reportWriteError"
  > &
    Partial<
      Pick<TerminalStoreState, "setCommandTargetRoot">
    > = useTerminalStore.getState(),
  writeCommand: (input: {
    terminalId: string;
    data: string;
  }) => Promise<void> = writeTerminal,
): Promise<void> {
  store.setCommandTargetRoot?.(req.root);
  store.setDrawerOpen(true);
  const tab = await store.createTab(req.root, { label: req.title });
  if (!tab) return;
  try {
    await writeCommand({
      terminalId: tab.terminalId,
      data: `${req.command}\n`,
    });
  } catch (error) {
    store.reportWriteError(tab.terminalId, error);
  }
}
