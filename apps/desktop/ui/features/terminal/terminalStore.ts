/**
 * Per-execution-root integrated terminal drawer, multi-tab, and split-pane lifecycle store.
 * Persists only drawer height preference in WebView localStorage; never auto-opens or auto-spawns
 * PTYs on cold launch or blank workspace/worktree switches. All PTY mutations delegate via `agent/client.ts`.
 */

import type { CreateTerminalInput, TerminalSessionInfo } from "@pamu/contracts";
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
import {
  buildExecutionRootKey,
  normalizeWorktreePath,
} from "@/lib/executionRoot";
import {
  type TerminalCommandLaunchRequest,
  type TerminalExecutionRootRef,
  useWorkbenchSyncStore,
} from "@/state";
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
  formatShellDisplayName,
  getActiveTerminalCountForRoot,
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
  getActiveTerminalCountForRoot,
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

export interface TerminalStoreTransport {
  createTerminal(input: CreateTerminalInput): Promise<TerminalSessionInfo>;
  listTerminals(
    workspaceId?: string | null,
    worktreePath?: string | null,
  ): Promise<TerminalSessionInfo[]>;
  stopTerminal(terminalId: string): Promise<TerminalSessionInfo>;
  restartTerminal(terminalId: string): Promise<TerminalSessionInfo>;
  clearTerminal(terminalId: string): Promise<void>;
  closeTerminal(terminalId: string): Promise<void>;
}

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
  reportWriteError: (rootKey: string, error: unknown) => void;
  applySessionUpdate: (session: TerminalSessionInfo) => void;
  handleSessionClosed: (rootKey: string, terminalId: string) => void;
  dismissNotice: (rootKey: string) => void;
  clearCreationError: (rootKey: string) => void;
  pruneExecutionRoot: (rootKey: string) => void;
  pruneWorkspaceRoots: (workspaceId: string) => void;
  resetForTests: () => void;
}

const defaultTerminalTransport: TerminalStoreTransport = {
  createTerminal,
  listTerminals,
  stopTerminal,
  restartTerminal,
  clearTerminal,
  closeTerminal,
};

const PersistedTerminalDrawerSchema = z.object({
  drawerSize: z.number().optional(),
});

interface TerminalStoreContext {
  transport: TerminalStoreTransport;
  get: () => TerminalStoreState;
  set: StoreApi<TerminalStoreState>["setState"];
  updateRoot: (
    rootKey: string,
    updater: (
      current: ExecutionRootTerminalState,
    ) => ExecutionRootTerminalState,
  ) => void;
  setErrorNotice: (rootKey: string, error: unknown) => void;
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
  const { transport, get, updateRoot } = ctx;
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
    const created = await transport.createTerminal({
      workspaceId: target.workspaceId,
      worktreePath: target.worktreePath,
      cwd: null,
      shell: null,
      label,
      cols: null,
      rows: null,
    });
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
  const { transport, get, set } = ctx;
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
        set({ drawerOpen: false });
        return;
      }
      await get().openDrawerForRoot(target);
    },

    // Pulls authoritative open terminal sessions for one execution root without auto-spawning.
    syncTerminalsForRoot: async (target) => {
      try {
        const rawSessions = await transport.listTerminals(
          target.workspaceId,
          target.worktreePath,
        );
        const sessions = rawSessions.filter(
          (session) =>
            buildExecutionRootKey(session.workspaceId, session.worktreePath) ===
            target.rootKey,
        );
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
  | "splitPane"
  | "unsplitPanes"
  | "selectTab"
  | "closeTab"
  | "stopSession"
  | "restartSession"
  | "clearSession"
  | "reportWriteError"
> {
  const { transport, get, updateRoot, setErrorNotice } = ctx;
  return {
    // Spawns a new stable-labeled terminal tab in `target` and surfaces structured error/retry feedback on failure.
    createTab: (target, options) =>
      spawnTerminalSession(ctx, target, { label: options?.label }),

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

    // Closes a terminal tab on the host, removing it locally if already gone (`terminal_not_found`).
    closeTab: async (rootKey, terminalId) => {
      try {
        await transport.closeTerminal(terminalId);
      } catch (error) {
        if (!hasCommandFailureCode(error, "terminal_not_found")) {
          setErrorNotice(rootKey, error);
          return;
        }
      }
      get().handleSessionClosed(rootKey, terminalId);
    },

    // Stops a running terminal session while keeping its tab and scrollback open.
    stopSession: async (rootKey, terminalId) => {
      try {
        const updated = await transport.stopTerminal(terminalId);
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
        const updated = await transport.restartTerminal(terminalId);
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
        await transport.clearTerminal(terminalId);
      } catch (error) {
        setErrorNotice(rootKey, error);
      }
    },

    // Surfaces a viewport write failure (e.g. > 64 KiB paste rejection) as an inline header notice.
    reportWriteError: (rootKey, error) => {
      setErrorNotice(rootKey, error);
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
  | "resetForTests"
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

    // Removes a closed terminal tab, collapses split if down to 1 pane, and collapses drawer when last tab closes.
    handleSessionClosed: (rootKey, terminalId) => {
      set((state) => {
        const current = state.byRoot[rootKey];
        if (!current) return state;
        const transition = computeClosedTabTransition(current, terminalId);
        if (!transition) return state;
        const nextByRoot = { ...state.byRoot };
        if (isSliceEmptyAndIdle(transition.nextSlice)) {
          delete nextByRoot[rootKey];
        } else {
          nextByRoot[rootKey] = transition.nextSlice;
        }
        return {
          drawerOpen: transition.shouldCollapseDrawer
            ? false
            : state.drawerOpen,
          commandTargetRoot: transition.shouldCollapseDrawer
            ? null
            : state.commandTargetRoot,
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
      set((state) => {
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
      const prefix = `${workspaceId}::`;
      set((state) => {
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

    // Resets in-memory terminal store state cleanly between unit tests.
    resetForTests: () => {
      set({
        drawerOpen: false,
        drawerSize: DEFAULT_TERMINAL_DRAWER_SIZE,
        commandTargetRoot: null,
        byRoot: {},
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

// Builds a testable Zustand store bound to an injectable `TerminalStoreTransport`.
export function createTerminalStore(
  transport: TerminalStoreTransport = defaultTerminalTransport,
  initialState?: Partial<
    Pick<TerminalStoreState, "drawerOpen" | "drawerSize" | "byRoot">
  >,
): UseBoundStore<StoreApi<TerminalStoreState>> {
  return create<TerminalStoreState>()(
    persist(
      (set, get) => {
        const updateRoot = createUpdateRoot(set);
        const ctx: TerminalStoreContext = {
          transport,
          get,
          set,
          updateRoot,
          setErrorNotice: (rootKey, error) => {
            updateRoot(rootKey, (slice) => ({
              ...slice,
              notice: classifyTerminalError(error),
            }));
          },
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
    store.reportWriteError(req.root.rootKey, error);
  }
}

useWorkbenchSyncStore.subscribe((state, prev) => {
  const req = state.pendingTerminalCommand;
  if (req && req !== prev.pendingTerminalCommand) {
    useWorkbenchSyncStore.getState().consumePendingTerminalCommand(req.seq);
    void dispatchPendingTerminalCommand(req);
  }
  const removed = state.lastExecutionRootRemoved;
  if (removed && removed !== prev.lastExecutionRootRemoved) {
    const terminal = useTerminalStore.getState();
    const worktreePath = normalizeWorktreePath(removed.worktreePath);
    if (worktreePath) {
      terminal.pruneExecutionRoot(
        buildExecutionRootKey(removed.workspaceId, worktreePath),
      );
    } else {
      terminal.pruneWorkspaceRoots(removed.workspaceId);
    }
  }
});
