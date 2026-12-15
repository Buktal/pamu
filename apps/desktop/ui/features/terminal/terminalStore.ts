/**
 * Per-execution-root integrated terminal drawer and multi-tab lifecycle store.
 * Persists only drawer height preference in WebView localStorage; never auto-opens or auto-spawns
 * PTYs on cold launch or blank workspace/worktree switches. All PTY mutations delegate via `agent/client.ts`.
 */

import type { CreateTerminalInput, TerminalSessionInfo } from "@pamu/contracts";
import { clamp } from "es-toolkit";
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
import { extractErrorMessage } from "@/i18n";
import {
  buildExecutionRootKey,
  normalizeWorktreePath,
} from "@/lib/executionRoot";
import {
  type TerminalCommandLaunchRequest,
  type TerminalExecutionRootRef,
  useWorkbenchSyncStore,
} from "@/state";

export type { TerminalExecutionRootRef };

export const DEFAULT_TERMINAL_DRAWER_SIZE = 32;
export const MIN_TERMINAL_DRAWER_SIZE = 18;
export const MAX_TERMINAL_DRAWER_SIZE = 70;

const TERMINAL_DRAWER_STORAGE_KEY = "pamu.terminalDrawerState.v1";

export type TerminalNoticeKind =
  | "workspaceLimit"
  | "globalLimit"
  | "writeTooLarge"
  | "error";

export interface TerminalInlineNotice {
  kind: TerminalNoticeKind;
  message: string;
  retryable?: boolean;
}

export interface ExecutionRootTerminalState {
  tabs: TerminalSessionInfo[];
  activeTerminalId: string | null;
  creating: boolean;
  notice: TerminalInlineNotice | null;
  creationError: string | null;
}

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

const EMPTY_ROOT_TERMINAL_STATE: ExecutionRootTerminalState = {
  tabs: [],
  activeTerminalId: null,
  creating: false,
  notice: null,
  creationError: null,
};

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

// Clamps a persisted or dragged bottom drawer percentage height within safe bounds.
export function clampTerminalDrawerSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_TERMINAL_DRAWER_SIZE;
  return clamp(size, MIN_TERMINAL_DRAWER_SIZE, MAX_TERMINAL_DRAWER_SIZE);
}

// Allocates the smallest free stable tab label (`<workspace>`, `<workspace> 2`, ...) without renaming existing tabs.
export function allocateNextTabLabel(
  workspaceName: string,
  existingLabels: readonly string[],
): string {
  const baseName = workspaceName.trim() || "terminal";
  const used = new Set(existingLabels);
  if (!used.has(baseName)) {
    return baseName;
  }
  let index = 2;
  while (used.has(`${baseName} ${index}`)) {
    index += 1;
  }
  return `${baseName} ${index}`;
}

// Extracts a compact shell executable basename for the terminal header strip while preserving full path in tooltips.
export function formatShellDisplayName(shellPath: string): string {
  const trimmed = shellPath.trim();
  if (!trimmed) return "shell";
  const segments = trimmed.split(/[\\/]/).filter((part) => part.length > 0);
  const last = segments[segments.length - 1] ?? trimmed;
  return last.replace(/\.exe$/i, "");
}

// Classifies a backend terminal mutation error into root-cap, global-cap, write-limit, or generic notice.
export function classifyTerminalError(error: unknown): TerminalInlineNotice {
  const message = extractErrorMessage(error) ?? "Terminal operation failed";
  if (hasCommandFailureCode(error, "terminal_workspace_limit_reached")) {
    return { kind: "workspaceLimit", message };
  }
  if (hasCommandFailureCode(error, "terminal_global_limit_reached")) {
    return { kind: "globalLimit", message };
  }
  if (hasCommandFailureCode(error, "terminal_write_too_large")) {
    return { kind: "writeTooLarge", message };
  }
  return { kind: "error", message };
}

// Returns the execution-root terminal slice or an immutable empty default.
export function getExecutionRootTerminalState(
  byRoot: Record<string, ExecutionRootTerminalState>,
  rootKey: string | null,
): ExecutionRootTerminalState {
  if (!rootKey) return EMPTY_ROOT_TERMINAL_STATE;
  return byRoot[rootKey] ?? EMPTY_ROOT_TERMINAL_STATE;
}

// Counts active (`starting` or `running`) terminal sessions currently tracked for one execution root.
export function getActiveTerminalCountForRoot(
  byRoot: Record<string, ExecutionRootTerminalState>,
  rootKey: string | null,
): number {
  const slice = getExecutionRootTerminalState(byRoot, rootKey);
  return slice.tabs.filter(
    (tab) => tab.status === "starting" || tab.status === "running",
  ).length;
}

// Reconciles an execution-root slice with the authoritative list of sessions fetched from the host.
function reconcileSyncedSlice(
  current: ExecutionRootTerminalState,
  sessions: TerminalSessionInfo[],
): ExecutionRootTerminalState {
  const activeStillExists =
    current.activeTerminalId !== null &&
    sessions.some((s) => s.terminalId === current.activeTerminalId);
  return {
    ...current,
    tabs: sessions,
    activeTerminalId: activeStillExists
      ? current.activeTerminalId
      : (sessions[0]?.terminalId ?? null),
    creationError: sessions.length > 0 ? null : current.creationError,
  };
}

// Inserts or updates a newly created terminal session in an execution-root slice and makes it active.
function applyCreatedTab(
  slice: ExecutionRootTerminalState,
  created: TerminalSessionInfo,
): ExecutionRootTerminalState {
  const exists = slice.tabs.some(
    (tab) => tab.terminalId === created.terminalId,
  );
  return {
    ...slice,
    creating: false,
    tabs: exists
      ? slice.tabs.map((tab) =>
          tab.terminalId === created.terminalId ? created : tab,
        )
      : [...slice.tabs, created],
    activeTerminalId: created.terminalId,
    notice: null,
    creationError: null,
  };
}

// Records a create failure cleanly for both 0-tab roots (full error + Retry) and multi-tab roots (retryable notice).
function applyCreateFailure(
  slice: ExecutionRootTerminalState,
  classified: TerminalInlineNotice,
): ExecutionRootTerminalState {
  if (slice.tabs.length === 0 && classified.kind === "error") {
    return {
      ...slice,
      creating: false,
      creationError: classified.message,
      notice: null,
    };
  }
  return {
    ...slice,
    creating: false,
    notice:
      classified.kind === "error"
        ? { ...classified, retryable: true }
        : classified,
  };
}

// Removes a closed tab from one execution-root slice and chooses the nearest remaining active tab.
function computeClosedTabTransition(
  current: ExecutionRootTerminalState,
  terminalId: string,
): {
  nextSlice: ExecutionRootTerminalState;
  shouldCollapseDrawer: boolean;
} | null {
  const closedIndex = current.tabs.findIndex(
    (tab) => tab.terminalId === terminalId,
  );
  if (closedIndex === -1) return null;
  const remaining = current.tabs.filter((tab) => tab.terminalId !== terminalId);
  const nextActive =
    current.activeTerminalId === terminalId
      ? (remaining[Math.max(0, closedIndex - 1)]?.terminalId ?? null)
      : current.activeTerminalId;
  return {
    shouldCollapseDrawer: remaining.length === 0,
    nextSlice: {
      ...current,
      tabs: remaining,
      activeTerminalId: nextActive,
      notice: null,
    },
  };
}

// Returns whether an execution-root slice has no tabs and no active creation or error banner.
function isSliceEmptyAndIdle(slice: ExecutionRootTerminalState): boolean {
  return (
    !slice.creating &&
    slice.notice === null &&
    slice.creationError === null &&
    slice.tabs.length === 0
  );
}

// Returns whether a background root holds no live/starting tabs and no active creation/error state.
function isInactiveExitedSlice(slice: ExecutionRootTerminalState): boolean {
  return (
    !slice.creating &&
    slice.notice === null &&
    slice.creationError === null &&
    (slice.tabs.length === 0 || slice.tabs.every((t) => t.status === "exited"))
  );
}

// Reconciles `byRoot` after syncing `activeRootKey`, sweeping empty or exited inactive background slices.
function reconcileByRootAfterSync(
  prevByRoot: Record<string, ExecutionRootTerminalState>,
  activeRootKey: string,
  nextActiveSlice: ExecutionRootTerminalState,
): Record<string, ExecutionRootTerminalState> {
  const nextByRoot: Record<string, ExecutionRootTerminalState> = {};
  for (const [key, slice] of Object.entries(prevByRoot)) {
    if (key === activeRootKey) continue;
    if (!isInactiveExitedSlice(slice)) {
      nextByRoot[key] = slice;
    }
  }
  if (!isSliceEmptyAndIdle(nextActiveSlice)) {
    nextByRoot[activeRootKey] = nextActiveSlice;
  }
  return nextByRoot;
}

// Removes all matching execution-root slices from `byRoot`.
function omitRootsMatching(
  prevByRoot: Record<string, ExecutionRootTerminalState>,
  predicate: (key: string) => boolean,
): Record<string, ExecutionRootTerminalState> | null {
  let changed = false;
  const nextByRoot: Record<string, ExecutionRootTerminalState> = {};
  for (const [key, slice] of Object.entries(prevByRoot)) {
    if (predicate(key)) {
      changed = true;
    } else {
      nextByRoot[key] = slice;
    }
  }
  return changed ? nextByRoot : null;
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
        // Updates one execution-root slice immutably without disturbing sibling worktrees or workspaces.
        const updateRoot = (
          rootKey: string,
          updater: (
            current: ExecutionRootTerminalState,
          ) => ExecutionRootTerminalState,
        ) => {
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

        // Records a classified inline error notice on one execution-root slice.
        const setErrorNotice = (rootKey: string, error: unknown) => {
          updateRoot(rootKey, (slice) => ({
            ...slice,
            notice: classifyTerminalError(error),
          }));
        };

        return {
          drawerOpen: initialState?.drawerOpen ?? false,
          drawerSize:
            initialState?.drawerSize !== undefined
              ? clampTerminalDrawerSize(initialState.drawerSize)
              : DEFAULT_TERMINAL_DRAWER_SIZE,
          commandTargetRoot: null,
          byRoot: initialState?.byRoot ?? {},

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
          setCommandTargetRoot: (commandTargetRoot) =>
            set({ commandTargetRoot }),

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
                  buildExecutionRootKey(
                    session.workspaceId,
                    session.worktreePath,
                  ) === target.rootKey,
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
              return getExecutionRootTerminalState(get().byRoot, target.rootKey)
                .tabs;
            }
          },

          // Spawns a new stable-labeled terminal tab in `target` and surfaces structured error/retry feedback on failure.
          createTab: async (target, options) => {
            const current = getExecutionRootTerminalState(
              get().byRoot,
              target.rootKey,
            );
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
              const requestedLabel = options?.label?.trim();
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
                applyCreatedTab(slice, created),
              );
              return created;
            } catch (error) {
              const classified = classifyTerminalError(error);
              updateRoot(target.rootKey, (slice) =>
                applyCreateFailure(slice, classified),
              );
              return null;
            }
          },

          // Selects one open terminal tab within `rootKey` and clears transient notices.
          selectTab: (rootKey, terminalId) => {
            updateRoot(rootKey, (slice) => {
              if (!slice.tabs.some((tab) => tab.terminalId === terminalId)) {
                return slice;
              }
              return { ...slice, activeTerminalId: terminalId, notice: null };
            });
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

          // Applies a live session metadata update received from the terminal stream to its owning execution root.
          applySessionUpdate: (session) => {
            const rootKey = buildExecutionRootKey(
              session.workspaceId,
              session.worktreePath ?? null,
            );
            updateRoot(rootKey, (slice) => {
              if (
                !slice.tabs.some((tab) => tab.terminalId === session.terminalId)
              ) {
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

          // Removes a closed terminal tab and collapses the drawer when the root's last tab closes.
          handleSessionClosed: (rootKey, terminalId) => {
            set((state) => {
              const current = state.byRoot[rootKey];
              if (!current) return state;
              const transition = computeClosedTabTransition(
                current,
                terminalId,
              );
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
      },
      {
        name: TERMINAL_DRAWER_STORAGE_KEY,
        storage: createJSONStorage(() => window.localStorage),
        partialize: (state) => ({ drawerSize: state.drawerSize }),
        merge: (persisted, current) => {
          if (initialState?.drawerSize !== undefined) return current;
          const parsed = PersistedTerminalDrawerSchema.safeParse(persisted);
          if (!parsed.success || parsed.data.drawerSize === undefined) {
            return current;
          }
          return {
            ...current,
            drawerSize: clampTerminalDrawerSize(parsed.data.drawerSize),
          };
        },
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
