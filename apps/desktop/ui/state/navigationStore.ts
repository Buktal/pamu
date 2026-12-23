/**
 * Authoritative `SessionStage` and desktop navigation store owning top-level workspace/settings mode,
 * active workspace & thread selection, atomic thread projection activation, anchored search jumps,
 * in-thread Mod+F search state, and settings category navigation.
 */

import { create, type StoreApi } from "zustand";
import { threadProjectionStore } from "@/agent/projection";
import { useDialogStore } from "./dialogStore";

export type ShellView = "home" | "settings";
export type MarketplaceView = "store" | "detail" | "manage";
export type SettingsSection =
  | "general"
  | "providers"
  | "appearance"
  | "shortcuts"
  | "extensions-mcp"
  | "extensions-rules-skills"
  | "usage"
  | "archive"
  | "data-storage"
  | "about";

export type UsageSettingsTab = "app-usage" | "runtime-status";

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
  searchOpen: boolean;
  searchFocusNonce: number;
  primedSearch: PrimedThreadSearch | null;
}

export interface NavigationStoreState extends SessionStage {
  marketplaceView: MarketplaceView;
  selectedMarketplaceAgentId: string | null;
  settingsSection: SettingsSection;
  usageSettingsTab: UsageSettingsTab;
  selectedExtensionsWorkspaceId: string | null;
  selectedExtensionsProviderInstanceId: string | null;
  selectedSettingsInstanceId: string;
  settingsSearch: string;
  setActiveView: (view: ShellView) => void;
  openMarketplace: (options?: OpenMarketplaceOptions) => void;
  setMarketplaceView: (view: MarketplaceView) => void;
  selectMarketplaceAgent: (agentId: string | null) => void;
  selectWorkspace: (workspaceId: string | null) => void;
  selectThread: (threadId: string | null, workspaceId?: string | null) => void;
  startNewThread: (workspaceId?: string | null) => void;
  openSearchHit: (params: OpenSearchHitParams) => void;
  openThreadAtTurn: (params: OpenThreadAtTurnParams) => void;
  setSearchOpen: (open: boolean) => void;
  toggleSearch: () => void;
  setSettingsSection: (section: SettingsSection) => void;
  setUsageSettingsTab: (tab: UsageSettingsTab) => void;
  openUsageSettings: (tab?: UsageSettingsTab) => void;
  setSelectedExtensionsWorkspaceId: (workspaceId: string | null) => void;
  setSelectedExtensionsProviderInstanceId: (instanceId: string | null) => void;
  openExtensionsSettings: (
    tab: "mcp" | "rules-skills",
    workspaceId?: string | null,
  ) => void;
  openProviderSettings: (
    instanceId?: string,
    availableInstanceIds?: readonly string[],
  ) => void;
  openArchiveSettings: () => void;
  openDataStorageSettings: () => void;
  setSelectedSettingsInstanceId: (instanceId: string) => void;
  setSettingsSearch: (query: string) => void;
  reconcileDeletedInstance: (
    deletedInstanceId: string,
    remainingInstanceIds: readonly string[],
  ) => void;
  reset: () => void;
}

type NavigationSet = StoreApi<NavigationStoreState>["setState"];
type NavigationGet = StoreApi<NavigationStoreState>["getState"];

let nextPrimedNonce = 0;

const INITIAL_NAVIGATION_STATE = {
  activeView: "home" as ShellView,
  activeWorkspaceId: null as string | null,
  activeThreadId: null as string | null,
  searchOpen: false,
  searchFocusNonce: 0,
  primedSearch: null as PrimedThreadSearch | null,
  marketplaceView: "manage" as MarketplaceView,
  selectedMarketplaceAgentId: null as string | null,
  settingsSection: "appearance" as SettingsSection,
  usageSettingsTab: "app-usage" as UsageSettingsTab,
  selectedExtensionsWorkspaceId: null as string | null,
  selectedExtensionsProviderInstanceId: null as string | null,
  selectedSettingsInstanceId: "claude",
  settingsSearch: "",
};

// Synchronizes `threadProjectionStore` when leaving or entering the live home thread stage.
function syncProjectionForViewTransition(
  prevView: ShellView,
  nextView: ShellView,
  activeThreadId: string | null,
): void {
  if (prevView === nextView) return;
  if (nextView === "settings") {
    void threadProjectionStore.getState().activateThread(null);
  } else if (activeThreadId !== null) {
    void threadProjectionStore.getState().activateThread(activeThreadId);
  }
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
    selectedExtensionsProviderInstanceId:
      state.selectedExtensionsProviderInstanceId === deletedInstanceId
        ? null
        : state.selectedExtensionsProviderInstanceId,
  };
}

// Builds atomic SessionStage actions coordinating view, workspace, active thread, projection, and Mod+F search.
function createSessionStageActions(
  set: NavigationSet,
  get: NavigationGet,
): Pick<
  NavigationStoreState,
  | "setActiveView"
  | "selectWorkspace"
  | "selectThread"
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
        searchOpen: activeView === "settings" ? false : state.searchOpen,
        primedSearch: activeView === "settings" ? null : state.primedSearch,
      }));
      syncProjectionForViewTransition(
        prev.activeView,
        activeView,
        prev.activeThreadId,
      );
    },

    // Selects the active workspace for new tasks without forcing a view jump from settings.
    selectWorkspace: (activeWorkspaceId) => set({ activeWorkspaceId }),

    // Atomically opens a persisted thread in the main canvas, clears stale search jumps, and activates its projection.
    selectThread: (activeThreadId, workspaceId) => {
      const prev = get();
      const unchanged =
        prev.activeView === "home" && prev.activeThreadId === activeThreadId;
      set((state) => ({
        activeView: "home",
        activeThreadId,
        activeWorkspaceId:
          workspaceId !== undefined ? workspaceId : state.activeWorkspaceId,
        searchOpen: unchanged ? state.searchOpen : false,
        primedSearch: unchanged ? state.primedSearch : null,
      }));
      if (!unchanged) {
        void threadProjectionStore.getState().activateThread(activeThreadId);
      }
    },

    // Returns to the home composer to start a new thread and tears down any active thread projection stream.
    startNewThread: (workspaceId) => {
      const prev = get();
      const shouldDeactivate =
        prev.activeView === "home" && prev.activeThreadId !== null;
      set((state) => ({
        activeView: "home",
        activeThreadId: null,
        activeWorkspaceId:
          workspaceId !== undefined ? workspaceId : state.activeWorkspaceId,
        searchOpen: false,
        primedSearch: null,
      }));
      if (shouldDeactivate) {
        void threadProjectionStore.getState().activateThread(null);
      }
    },

    // Atomically selects a search-hit thread, anchors its projection turn, closes the command palette, and primes Mod+F.
    openSearchHit: ({ threadId, workspaceId, turnId, query, matchKind }) => {
      useDialogStore.getState().setCommandPaletteOpen(false);
      const trimmedQuery = query.trim();
      const shouldPrime = Boolean(turnId && trimmedQuery.length > 0);
      let nonce = 0;
      if (shouldPrime) {
        nextPrimedNonce += 1;
        nonce = nextPrimedNonce;
      }

      set((state) => ({
        activeView: "home",
        activeThreadId: threadId,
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

      void threadProjectionStore
        .getState()
        .activateThread(
          threadId,
          turnId ? { anchorTurnId: turnId } : undefined,
        );
    },

    // Navigates directly to a target thread and optionally anchors its timeline on a specific turn without priming search.
    openThreadAtTurn: ({ threadId, workspaceId, turnId }) => {
      set((state) => ({
        activeView: "home",
        activeThreadId: threadId,
        activeWorkspaceId:
          workspaceId !== undefined && workspaceId !== null
            ? workspaceId
            : state.activeWorkspaceId,
        searchOpen: false,
        primedSearch: null,
      }));
      void threadProjectionStore
        .getState()
        .activateThread(
          threadId,
          turnId ? { anchorTurnId: turnId } : undefined,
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
  | "setUsageSettingsTab"
  | "openUsageSettings"
  | "setSelectedExtensionsWorkspaceId"
  | "setSelectedExtensionsProviderInstanceId"
  | "openExtensionsSettings"
  | "openProviderSettings"
  | "openArchiveSettings"
  | "openDataStorageSettings"
  | "setSelectedSettingsInstanceId"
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
    syncProjectionForViewTransition(
      prev.activeView,
      "settings",
      prev.activeThreadId,
    );
  };

  return {
    openMarketplace: (options) =>
      enterSettings((state) => resolveMarketplacePatch(state, options)),
    setMarketplaceView: (marketplaceView) =>
      enterSettings({ settingsSection: "providers", marketplaceView }),
    selectMarketplaceAgent: (agentId) =>
      enterSettings({
        settingsSection: "providers",
        selectedMarketplaceAgentId: agentId,
        marketplaceView: agentId ? "detail" : "store",
      }),
    setSettingsSection: (settingsSection) => enterSettings({ settingsSection }),
    setUsageSettingsTab: (usageSettingsTab) => set({ usageSettingsTab }),
    openUsageSettings: (tab = "app-usage") =>
      enterSettings({ settingsSection: "usage", usageSettingsTab: tab }),
    setSelectedExtensionsWorkspaceId: (selectedExtensionsWorkspaceId) =>
      set({ selectedExtensionsWorkspaceId }),
    setSelectedExtensionsProviderInstanceId: (
      selectedExtensionsProviderInstanceId,
    ) => set({ selectedExtensionsProviderInstanceId }),
    openExtensionsSettings: (tab, workspaceId) =>
      enterSettings((state) => ({
        settingsSection:
          tab === "mcp" ? "extensions-mcp" : "extensions-rules-skills",
        selectedExtensionsWorkspaceId:
          workspaceId !== undefined
            ? workspaceId
            : state.selectedExtensionsWorkspaceId,
      })),
    openProviderSettings: (instanceId, availableInstanceIds) =>
      enterSettings((state) =>
        resolveProviderSettingsPatch(state, instanceId, availableInstanceIds),
      ),
    openArchiveSettings: () => enterSettings({ settingsSection: "archive" }),
    openDataStorageSettings: () =>
      enterSettings({ settingsSection: "data-storage" }),
    setSelectedSettingsInstanceId: (selectedSettingsInstanceId) =>
      set({ selectedSettingsInstanceId }),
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

// Single authoritative Zustand store managing SessionStage, workspace/thread navigation, and settings views.
export const useNavigationStore = create<NavigationStoreState>((set, get) => ({
  ...INITIAL_NAVIGATION_STATE,
  ...createSessionStageActions(set, get),
  ...createSettingsNavigationActions(set, get),
  reset: () => {
    set({ ...INITIAL_NAVIGATION_STATE });
    void threadProjectionStore.getState().activateThread(null);
  },
}));
