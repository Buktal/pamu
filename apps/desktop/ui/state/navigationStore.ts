/**
 * Authoritative `SessionStage` and desktop navigation store owning top-level workspace/settings mode,
 * active workspace & thread selection, atomic thread projection activation, anchored search jumps,
 * in-thread Mod+F search state, and settings category navigation.
 */

import { create, type StoreApi } from "zustand";
import { threadProjectionStore } from "@/agent/projection";
import { useDialogStore } from "./dialogStore";

export type ShellView = "home" | "schedules" | "settings";
export type ThreadStageMode = "chat" | "trace";
export type MarketplaceView = "store" | "detail" | "manage";
export type SettingsSection =
  | "general"
  | "providers"
  | "appearance"
  | "shortcuts"
  | "permissions"
  | "extensions-mcp"
  | "local-mcp"
  | "extensions-skills"
  | "extensions-rules"
  | "usage"
  | "archive"
  | "data-storage"
  | "about";

export interface PrimedThreadSearch {
  query: string;
  turnId: string;
  matchKind?: "user" | "assistant";
  nonce: number;
}

export interface OpenSearchHitParams {
  threadId: string;
  workspaceId: string | null;
  turnId: string | null;
  query: string;
  matchKind?: "user" | "assistant";
}

export interface OpenThreadAtTurnParams {
  threadId: string;
  workspaceId?: string | null;
  turnId?: string | null;
}

export interface NavigableThreadRef {
  id: string;
  workspaceId?: string | null;
  archivedAt?: number | null;
}

export interface NavigateThreadHistoryOptions {
  availableThreads?: readonly NavigableThreadRef[];
}

export const MAX_THREAD_HISTORY_ENTRIES = 50;

export interface OpenMarketplaceOptions {
  view?: MarketplaceView;
  agentId?: string | null;
  instanceId?: string;
  availableInstanceIds?: readonly string[];
}

export interface SessionStage {
  activeView: ShellView;
  activeWorkspaceId: string | null;
  activeThreadId: string | null;
  threadStageMode: ThreadStageMode;
  homeComposerFocusNonce: number;
  schedulesResetNonce: number;
  searchOpen: boolean;
  searchFocusNonce: number;
  primedSearch: PrimedThreadSearch | null;
}

export interface NavigationStoreState extends SessionStage {
  threadHistory: string[];
  threadHistoryIndex: number;
  marketplaceView: MarketplaceView;
  selectedMarketplaceAgentId: string | null;
  settingsSection: SettingsSection;
  selectedExtensionsWorkspaceId: string | null;
  selectedExtensionsProviderInstanceId: string | null;
  selectedSettingsInstanceId: string;
  editingSettingsInstanceId: string | null;
  settingsSearch: string;
  setActiveView: (view: ShellView) => void;
  openSchedules: () => void;
  openMarketplace: (options?: OpenMarketplaceOptions) => void;
  setMarketplaceView: (view: MarketplaceView) => void;
  selectMarketplaceAgent: (agentId: string | null) => void;
  selectWorkspace: (workspaceId: string | null) => void;
  selectThread: (threadId: string | null, workspaceId?: string | null) => void;
  navigateThreadBack: (options?: NavigateThreadHistoryOptions) => string | null;
  navigateThreadForward: (
    options?: NavigateThreadHistoryOptions,
  ) => string | null;
  setThreadStageMode: (mode: ThreadStageMode) => void;
  openThreadTrace: (threadId: string, workspaceId?: string | null) => void;
  startNewThread: (workspaceId?: string | null) => void;
  openSearchHit: (params: OpenSearchHitParams) => void;
  openThreadAtTurn: (params: OpenThreadAtTurnParams) => void;
  setSearchOpen: (open: boolean) => void;
  toggleSearch: () => void;
  setSettingsSection: (section: SettingsSection) => void;
  openUsageSettings: () => void;
  setSelectedExtensionsWorkspaceId: (workspaceId: string | null) => void;
  setSelectedExtensionsProviderInstanceId: (instanceId: string | null) => void;
  openProviderSettings: (
    instanceId?: string,
    availableInstanceIds?: readonly string[],
  ) => void;
  openArchiveSettings: () => void;
  openDataStorageSettings: () => void;
  setSelectedSettingsInstanceId: (instanceId: string) => void;
  setEditingSettingsInstanceId: (instanceId: string | null) => void;
  setSettingsSearch: (query: string) => void;
  reconcileDeletedInstance: (
    deletedInstanceId: string,
    remainingInstanceIds: readonly string[],
  ) => void;
}

type NavigationSet = StoreApi<NavigationStoreState>["setState"];
type NavigationGet = StoreApi<NavigationStoreState>["getState"];

let nextPrimedNonce = 0;

const INITIAL_NAVIGATION_STATE = {
  activeView: "home" as ShellView,
  activeWorkspaceId: null as string | null,
  activeThreadId: null as string | null,
  threadStageMode: "chat" as ThreadStageMode,
  homeComposerFocusNonce: 0,
  schedulesResetNonce: 0,
  searchOpen: false,
  searchFocusNonce: 0,
  primedSearch: null as PrimedThreadSearch | null,
  threadHistory: [] as string[],
  threadHistoryIndex: -1,
  marketplaceView: "manage" as MarketplaceView,
  selectedMarketplaceAgentId: null as string | null,
  settingsSection: "appearance" as SettingsSection,
  selectedExtensionsWorkspaceId: null as string | null,
  selectedExtensionsProviderInstanceId: null as string | null,
  selectedSettingsInstanceId: "claude",
  editingSettingsInstanceId: null as string | null,
  settingsSearch: "",
};

// Appends `threadId` to the bounded navigation history stack, truncating any forward entries.
function recordThreadHistoryVisit(
  state: Pick<NavigationStoreState, "threadHistory" | "threadHistoryIndex">,
  threadId: string | null,
): Pick<NavigationStoreState, "threadHistory" | "threadHistoryIndex"> {
  if (!threadId) {
    return {
      threadHistory: state.threadHistory,
      threadHistoryIndex: state.threadHistoryIndex,
    };
  }
  if (state.threadHistory[state.threadHistoryIndex] === threadId) {
    return {
      threadHistory: state.threadHistory,
      threadHistoryIndex: state.threadHistoryIndex,
    };
  }
  const prefix = state.threadHistory.slice(0, state.threadHistoryIndex + 1);
  const appended = [...prefix, threadId];
  const bounded =
    appended.length > MAX_THREAD_HISTORY_ENTRIES
      ? appended.slice(appended.length - MAX_THREAD_HISTORY_ENTRIES)
      : appended;
  return {
    threadHistory: bounded,
    threadHistoryIndex: bounded.length - 1,
  };
}

// Steps backward or forward through recent-thread history, skipping deleted or archived threads.
function stepThreadHistory(
  state: NavigationStoreState,
  direction: -1 | 1,
  options?: NavigateThreadHistoryOptions,
): {
  targetThreadId: string;
  targetWorkspaceId: string | null;
  nextIndex: number;
} | null {
  const { threadHistory, threadHistoryIndex, activeThreadId } = state;
  if (threadHistory.length === 0) return null;

  const activeById = options?.availableThreads
    ? new Map(
        options.availableThreads
          .filter((thread) => thread.archivedAt == null)
          .map((thread) => [thread.id, thread]),
      )
    : null;

  const startIndex =
    direction === -1 && activeThreadId === null
      ? threadHistoryIndex
      : threadHistoryIndex + direction;

  for (
    let index = startIndex;
    index >= 0 && index < threadHistory.length;
    index += direction
  ) {
    const candidateId = threadHistory[index];
    if (!candidateId || candidateId === activeThreadId) continue;
    if (activeById) {
      const match = activeById.get(candidateId);
      if (!match) continue;
      return {
        targetThreadId: candidateId,
        targetWorkspaceId: match.workspaceId ?? null,
        nextIndex: index,
      };
    }
    return {
      targetThreadId: candidateId,
      targetWorkspaceId: null,
      nextIndex: index,
    };
  }
  return null;
}

// Synchronizes the primary stage's projection lease whenever top-level view or active thread changes.
function syncPrimaryStageProjection(
  prev: Pick<SessionStage, "activeView" | "activeThreadId">,
  next: Pick<SessionStage, "activeView" | "activeThreadId">,
  options?: { anchorTurnId?: string | null; forceActivate?: boolean },
): void {
  const projection = threadProjectionStore.getState();
  if (next.activeView !== "home") {
    if (prev.activeView === "home") {
      void projection.activateThread(null);
    }
    return;
  }
  if (next.activeThreadId === null) {
    if (prev.activeView === "home" && prev.activeThreadId !== null) {
      void projection.activateThread(null);
    }
    return;
  }
  const changed =
    prev.activeView !== "home" || prev.activeThreadId !== next.activeThreadId;
  if (!changed && !options?.forceActivate) return;
  const anchorTurnId = options?.anchorTurnId ?? undefined;
  void projection.activateThread(
    next.activeThreadId,
    anchorTurnId ? { anchorTurnId } : undefined,
  );
}

// Computes the Providers settings patch for opening a marketplace sub-view, agent detail, or instance.
function resolveMarketplacePatch(
  state: NavigationStoreState,
  options?: OpenMarketplaceOptions,
): Partial<NavigationStoreState> {
  const targetView: MarketplaceView =
    options?.view ??
    (options?.agentId ? "detail" : options?.instanceId ? "manage" : "store");
  const canSelectInstance =
    Boolean(options?.instanceId) &&
    (!options?.availableInstanceIds ||
      options.availableInstanceIds.includes(options.instanceId as string));
  return {
    activeView: "settings",
    searchOpen: false,
    primedSearch: null,
    settingsSection: "providers",
    marketplaceView: targetView,
    selectedMarketplaceAgentId:
      options?.agentId !== undefined
        ? options.agentId
        : state.selectedMarketplaceAgentId,
    selectedSettingsInstanceId: canSelectInstance
      ? (options?.instanceId as string)
      : state.selectedSettingsInstanceId,
    editingSettingsInstanceId: canSelectInstance
      ? (options?.instanceId as string)
      : targetView === "manage" && !options?.instanceId
        ? null
        : targetView === "store"
          ? null
          : state.editingSettingsInstanceId,
  };
}

// Computes the Providers settings patch when navigating directly to instance management.
function resolveProviderSettingsPatch(
  state: NavigationStoreState,
  instanceId?: string,
  availableInstanceIds?: readonly string[],
): Partial<NavigationStoreState> {
  const canSelect =
    Boolean(instanceId) &&
    (!availableInstanceIds ||
      availableInstanceIds.includes(instanceId as string));
  return {
    activeView: "settings",
    searchOpen: false,
    primedSearch: null,
    settingsSection: "providers",
    marketplaceView: "manage",
    selectedSettingsInstanceId: canSelect
      ? (instanceId as string)
      : state.selectedSettingsInstanceId,
    editingSettingsInstanceId: canSelect ? (instanceId as string) : null,
  };
}

// Reconciles selected provider instance IDs after one instance has been deleted.
function resolveDeletedInstancePatch(
  state: NavigationStoreState,
  deletedInstanceId: string,
  remainingInstanceIds: readonly string[],
): Partial<NavigationStoreState> {
  return {
    selectedSettingsInstanceId:
      state.selectedSettingsInstanceId === deletedInstanceId
        ? (remainingInstanceIds[0] ?? "claude")
        : state.selectedSettingsInstanceId,
    editingSettingsInstanceId:
      state.editingSettingsInstanceId === deletedInstanceId
        ? null
        : state.editingSettingsInstanceId,
    selectedExtensionsProviderInstanceId:
      state.selectedExtensionsProviderInstanceId === deletedInstanceId
        ? null
        : state.selectedExtensionsProviderInstanceId,
  };
}

// Builds search and Call Trace stage-mode actions sharing the active SessionStage.
function createStageSearchAndModeActions(
  set: NavigationSet,
  get: NavigationGet,
): Pick<
  NavigationStoreState,
  | "setThreadStageMode"
  | "openThreadTrace"
  | "openSearchHit"
  | "openThreadAtTurn"
  | "setSearchOpen"
  | "toggleSearch"
> {
  return {
    // Switches the active thread stage between conversation chat and the call-trace workbench.
    setThreadStageMode: (threadStageMode) =>
      set((state) => ({
        threadStageMode,
        searchOpen: threadStageMode === "trace" ? false : state.searchOpen,
        primedSearch: threadStageMode === "trace" ? null : state.primedSearch,
      })),

    // Opens a thread directly into the full-stage Call Trace workbench and activates its projection.
    openThreadTrace: (activeThreadId, workspaceId) => {
      const prev = get();
      set((state) => ({
        ...recordThreadHistoryVisit(state, activeThreadId),
        activeView: "home",
        activeThreadId,
        threadStageMode: "trace",
        activeWorkspaceId:
          workspaceId !== undefined && workspaceId !== null
            ? workspaceId
            : state.activeWorkspaceId,
        searchOpen: false,
        primedSearch: null,
      }));
      syncPrimaryStageProjection(prev, { activeView: "home", activeThreadId });
    },

    // Atomically selects a search-hit thread, anchors its projection turn, closes the command palette, and primes Mod+F.
    openSearchHit: ({ threadId, workspaceId, turnId, query, matchKind }) => {
      const prev = get();
      useDialogStore.getState().setCommandPaletteOpen(false);
      const trimmedQuery = query.trim();
      const shouldPrime = Boolean(turnId && trimmedQuery.length > 0);
      let nonce = 0;
      if (shouldPrime) {
        nextPrimedNonce += 1;
        nonce = nextPrimedNonce;
      }

      set((state) => ({
        ...recordThreadHistoryVisit(state, threadId),
        activeView: "home",
        activeThreadId: threadId,
        threadStageMode: "chat",
        activeWorkspaceId:
          workspaceId !== null ? workspaceId : state.activeWorkspaceId,
        searchOpen: shouldPrime,
        searchFocusNonce: shouldPrime
          ? state.searchFocusNonce + 1
          : state.searchFocusNonce,
        primedSearch:
          shouldPrime && turnId
            ? { query: trimmedQuery, turnId, matchKind, nonce }
            : null,
      }));

      syncPrimaryStageProjection(
        prev,
        { activeView: "home", activeThreadId: threadId },
        { anchorTurnId: turnId, forceActivate: true },
      );
    },

    // Navigates directly to a target thread and optionally anchors its timeline on a specific turn without priming search.
    openThreadAtTurn: ({ threadId, workspaceId, turnId }) => {
      const prev = get();
      set((state) => ({
        ...recordThreadHistoryVisit(state, threadId),
        activeView: "home",
        activeThreadId: threadId,
        threadStageMode: "chat",
        activeWorkspaceId:
          workspaceId !== undefined && workspaceId !== null
            ? workspaceId
            : state.activeWorkspaceId,
        searchOpen: false,
        primedSearch: null,
      }));
      syncPrimaryStageProjection(
        prev,
        { activeView: "home", activeThreadId: threadId },
        { anchorTurnId: turnId, forceActivate: true },
      );
    },

    // Opens or closes the active thread's Mod+F search bar, bumping focus when opening and clearing stale primed jumps on close.
    setSearchOpen: (open) =>
      set((state) => ({
        searchOpen: open,
        primedSearch: open ? state.primedSearch : null,
        searchFocusNonce: open
          ? state.searchFocusNonce + 1
          : state.searchFocusNonce,
      })),

    // Toggles the active thread's Mod+F search bar cleanly.
    toggleSearch: () => {
      get().setSearchOpen(!get().searchOpen);
    },
  };
}

// Builds atomic SessionStage actions coordinating view, workspace, active thread, projection, and Mod+F search.
function createSessionStageActions(
  set: NavigationSet,
  get: NavigationGet,
): Pick<
  NavigationStoreState,
  | "setActiveView"
  | "openSchedules"
  | "selectWorkspace"
  | "selectThread"
  | "setThreadStageMode"
  | "openThreadTrace"
  | "startNewThread"
  | "openSearchHit"
  | "openThreadAtTurn"
  | "setSearchOpen"
  | "toggleSearch"
> {
  return {
    // Switches the shell between workspace and settings modes while pausing/resuming live thread projection.
    setActiveView: (activeView) => {
      const prev = get();
      set((state) => ({
        activeView,
        searchOpen: activeView !== "home" ? false : state.searchOpen,
        primedSearch: activeView !== "home" ? null : state.primedSearch,
        settingsSearch: activeView === "settings" ? state.settingsSearch : "",
      }));
      syncPrimaryStageProjection(prev, {
        activeView,
        activeThreadId: prev.activeThreadId,
      });
    },

    // Opens the scheduled tasks workbench while keeping the workspace sidebar visible, returning push detail views to the list.
    openSchedules: () => {
      if (get().activeView === "schedules") {
        set((state) => ({
          schedulesResetNonce: state.schedulesResetNonce + 1,
        }));
        return;
      }
      get().setActiveView("schedules");
    },

    // Selects the active workspace for new tasks without forcing a view jump from settings.
    selectWorkspace: (activeWorkspaceId) => set({ activeWorkspaceId }),

    // Atomically opens a persisted thread in the main canvas, clears stale search jumps, and activates its projection.
    selectThread: (activeThreadId, workspaceId) => {
      const prev = get();
      const unchanged =
        prev.activeView === "home" && prev.activeThreadId === activeThreadId;
      set((state) => ({
        ...(unchanged ? {} : recordThreadHistoryVisit(state, activeThreadId)),
        activeView: "home",
        activeThreadId,
        threadStageMode: unchanged ? state.threadStageMode : "chat",
        activeWorkspaceId:
          workspaceId !== undefined ? workspaceId : state.activeWorkspaceId,
        searchOpen: unchanged ? state.searchOpen : false,
        primedSearch: unchanged ? state.primedSearch : null,
      }));
      if (!unchanged) {
        syncPrimaryStageProjection(prev, {
          activeView: "home",
          activeThreadId,
        });
      }
    },

    // Returns to the home composer to start a new thread, focuses the input, and tears down any active projection stream.
    startNewThread: (workspaceId) => {
      const prev = get();
      set((state) => ({
        activeView: "home",
        activeThreadId: null,
        threadStageMode: "chat",
        homeComposerFocusNonce: state.homeComposerFocusNonce + 1,
        activeWorkspaceId:
          workspaceId !== undefined ? workspaceId : state.activeWorkspaceId,
        searchOpen: false,
        primedSearch: null,
      }));
      syncPrimaryStageProjection(prev, {
        activeView: "home",
        activeThreadId: null,
      });
    },

    ...createStageSearchAndModeActions(set, get),
  };
}

// Builds Settings and Agent Marketplace navigation actions while pausing active thread projection on entry.
function createSettingsNavigationActions(
  set: NavigationSet,
  get: NavigationGet,
): Pick<
  NavigationStoreState,
  | "openMarketplace"
  | "setMarketplaceView"
  | "selectMarketplaceAgent"
  | "setSettingsSection"
  | "openUsageSettings"
  | "setSelectedExtensionsWorkspaceId"
  | "setSelectedExtensionsProviderInstanceId"
  | "openProviderSettings"
  | "openArchiveSettings"
  | "openDataStorageSettings"
  | "setSelectedSettingsInstanceId"
  | "setEditingSettingsInstanceId"
  | "setSettingsSearch"
  | "reconcileDeletedInstance"
> {
  // Applies a settings-view patch and pauses any active home thread projection stream cleanly.
  const enterSettings = (
    updater:
      | Partial<NavigationStoreState>
      | ((state: NavigationStoreState) => Partial<NavigationStoreState>),
  ): void => {
    const prev = get();
    set((state) => ({
      ...(typeof updater === "function" ? updater(state) : updater),
      activeView: "settings",
      searchOpen: false,
      primedSearch: null,
    }));
    syncPrimaryStageProjection(prev, {
      activeView: "settings",
      activeThreadId: prev.activeThreadId,
    });
  };

  return {
    openMarketplace: (options) =>
      enterSettings((state) => resolveMarketplacePatch(state, options)),
    setMarketplaceView: (marketplaceView) =>
      enterSettings({
        settingsSection: "providers",
        marketplaceView,
        editingSettingsInstanceId: null,
      }),
    selectMarketplaceAgent: (agentId) =>
      enterSettings({
        settingsSection: "providers",
        selectedMarketplaceAgentId: agentId,
        marketplaceView: agentId ? "detail" : "store",
      }),
    setSettingsSection: (settingsSection) => enterSettings({ settingsSection }),
    openUsageSettings: () => enterSettings({ settingsSection: "usage" }),
    setSelectedExtensionsWorkspaceId: (selectedExtensionsWorkspaceId) =>
      set({ selectedExtensionsWorkspaceId }),
    setSelectedExtensionsProviderInstanceId: (
      selectedExtensionsProviderInstanceId,
    ) => set({ selectedExtensionsProviderInstanceId }),
    openProviderSettings: (instanceId, availableInstanceIds) =>
      enterSettings((state) =>
        resolveProviderSettingsPatch(state, instanceId, availableInstanceIds),
      ),
    openArchiveSettings: () => enterSettings({ settingsSection: "archive" }),
    openDataStorageSettings: () =>
      enterSettings({ settingsSection: "data-storage" }),
    setSelectedSettingsInstanceId: (selectedSettingsInstanceId) =>
      set({ selectedSettingsInstanceId }),
    setEditingSettingsInstanceId: (editingSettingsInstanceId) =>
      set({ editingSettingsInstanceId }),
    setSettingsSearch: (settingsSearch) => set({ settingsSearch }),
    reconcileDeletedInstance: (deletedInstanceId, remainingInstanceIds) =>
      set((state) =>
        resolveDeletedInstancePatch(
          state,
          deletedInstanceId,
          remainingInstanceIds,
        ),
      ),
  };
}

// Builds recent-thread history back/forward actions on the shared SessionStage.
function createThreadHistoryActions(
  set: NavigationSet,
  get: NavigationGet,
): Pick<NavigationStoreState, "navigateThreadBack" | "navigateThreadForward"> {
  const navigateBy = (
    direction: -1 | 1,
    options?: NavigateThreadHistoryOptions,
  ): string | null => {
    const prev = get();
    const step = stepThreadHistory(prev, direction, options);
    if (!step) return null;
    set((state) => ({
      activeView: "home",
      activeThreadId: step.targetThreadId,
      threadStageMode: "chat",
      activeWorkspaceId: step.targetWorkspaceId ?? state.activeWorkspaceId,
      searchOpen: false,
      primedSearch: null,
      threadHistoryIndex: step.nextIndex,
    }));
    syncPrimaryStageProjection(prev, {
      activeView: "home",
      activeThreadId: step.targetThreadId,
    });
    return step.targetThreadId;
  };

  return {
    // Steps backward to the previous valid thread in recent navigation history.
    navigateThreadBack: (options) => navigateBy(-1, options),
    // Steps forward to the next valid thread in recent navigation history.
    navigateThreadForward: (options) => navigateBy(1, options),
  };
}

// Single authoritative Zustand store managing SessionStage, workspace/thread navigation, and settings views.
export const useNavigationStore = create<NavigationStoreState>((set, get) => ({
  ...INITIAL_NAVIGATION_STATE,
  ...createSessionStageActions(set, get),
  ...createThreadHistoryActions(set, get),
  ...createSettingsNavigationActions(set, get),
}));
