/**
 * Dedicated Zustand store owning top-level workspace/settings view navigation,
 * active workspace & thread selection, and settings category navigation.
 */

import { create } from "zustand";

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

export interface OpenMarketplaceOptions {
  view?: MarketplaceView;
  agentId?: string | null;
  instanceId?: string;
  availableInstanceIds?: readonly string[];
}

export interface NavigationStoreState {
  activeView: ShellView;
  activeWorkspaceId: string | null;
  activeThreadId: string | null;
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

const INITIAL_NAVIGATION_STATE = {
  activeView: "home" as ShellView,
  activeWorkspaceId: null as string | null,
  activeThreadId: null as string | null,
  marketplaceView: "manage" as MarketplaceView,
  selectedMarketplaceAgentId: null as string | null,
  settingsSection: "appearance" as SettingsSection,
  usageSettingsTab: "app-usage" as UsageSettingsTab,
  selectedExtensionsWorkspaceId: null as string | null,
  selectedExtensionsProviderInstanceId: null as string | null,
  selectedSettingsInstanceId: "claude",
  settingsSearch: "",
};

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

// Zustand store managing primary view mode, Settings -> Providers sub-views, workspace/thread selection, and settings navigation.
export const useNavigationStore = create<NavigationStoreState>((set) => ({
  ...INITIAL_NAVIGATION_STATE,

  // Switches the shell between workspace and settings modes.
  setActiveView: (activeView) => set({ activeView }),

  // Opens Settings -> Providers on a specific sub-view, optionally targeting an agent or configured instance.
  openMarketplace: (options) =>
    set((state) => resolveMarketplacePatch(state, options)),

  // Switches between the Providers management & catalog sub-views (`store`, `detail`, `manage`).
  setMarketplaceView: (marketplaceView) =>
    set({
      activeView: "settings",
      settingsSection: "providers",
      marketplaceView,
    }),

  // Selects an agent inside Settings -> Providers and opens its detail workbench when non-null.
  selectMarketplaceAgent: (agentId) =>
    set({
      activeView: "settings",
      settingsSection: "providers",
      selectedMarketplaceAgentId: agentId,
      marketplaceView: agentId ? "detail" : "store",
    }),

  // Selects the active workspace for new tasks without forcing a view jump from settings.
  selectWorkspace: (activeWorkspaceId) => set({ activeWorkspaceId }),

  // Opens a persisted thread in the main workspace canvas and aligns the active workspace.
  selectThread: (activeThreadId, workspaceId) =>
    set((state) => ({
      activeView: "home",
      activeThreadId,
      activeWorkspaceId:
        workspaceId !== undefined ? workspaceId : state.activeWorkspaceId,
    })),

  // Returns to the home composer to start a new thread, optionally targeting a specific workspace.
  startNewThread: (workspaceId) =>
    set((state) => ({
      activeView: "home",
      activeThreadId: null,
      activeWorkspaceId:
        workspaceId !== undefined ? workspaceId : state.activeWorkspaceId,
    })),

  // Selects the active category inside the settings view.
  setSettingsSection: (settingsSection) =>
    set({ activeView: "settings", settingsSection }),

  // Selects the active tab (`app-usage` or `runtime-status`) inside Settings -> Usage Stats.
  setUsageSettingsTab: (usageSettingsTab) => set({ usageSettingsTab }),

  // Jumps directly to Settings -> Usage Stats on the requested tab (defaulting to App Usage).
  openUsageSettings: (tab = "app-usage") =>
    set({
      activeView: "settings",
      settingsSection: "usage",
      usageSettingsTab: tab,
    }),

  // Selects the active scope (null = User Global, or a registered workspace ID) in Settings -> Extensions.
  setSelectedExtensionsWorkspaceId: (selectedExtensionsWorkspaceId) =>
    set({ selectedExtensionsWorkspaceId }),

  // Selects which provider instance is inspected in Settings -> Extensions (Rules & Skills / External MCP).
  setSelectedExtensionsProviderInstanceId: (
    selectedExtensionsProviderInstanceId,
  ) => set({ selectedExtensionsProviderInstanceId }),

  // Jumps directly to Settings -> Extensions (External MCP or Rules & Skills) with optional workspace scope.
  openExtensionsSettings: (tab, workspaceId) =>
    set((state) => ({
      activeView: "settings",
      settingsSection:
        tab === "mcp" ? "extensions-mcp" : "extensions-rules-skills",
      selectedExtensionsWorkspaceId:
        workspaceId !== undefined
          ? workspaceId
          : state.selectedExtensionsWorkspaceId,
    })),

  // Jumps directly to Settings -> Providers instance management, optionally focusing a valid instance identifier.
  openProviderSettings: (instanceId, availableInstanceIds) =>
    set((state) =>
      resolveProviderSettingsPatch(state, instanceId, availableInstanceIds),
    ),

  // Jumps directly to Settings -> Archive Management for storage inspection and cleanup.
  openArchiveSettings: () =>
    set({ activeView: "settings", settingsSection: "archive" }),

  // Jumps directly to Settings -> Data & Storage for snapshots, restore, and local-history reset.
  openDataStorageSettings: () =>
    set({ activeView: "settings", settingsSection: "data-storage" }),

  // Selects which provider instance is currently expanded inside Settings -> Providers.
  setSelectedSettingsInstanceId: (selectedSettingsInstanceId) =>
    set({ selectedSettingsInstanceId }),

  // Updates the live search filter inside the settings navigation sidebar.
  setSettingsSearch: (settingsSearch) => set({ settingsSearch }),

  // Adjusts selected settings instance cleanly if the currently viewed provider instance was deleted.
  reconcileDeletedInstance: (deletedInstanceId, remainingInstanceIds) =>
    set((state) =>
      resolveDeletedInstancePatch(
        state,
        deletedInstanceId,
        remainingInstanceIds,
      ),
    ),

  // Resets all navigation state cleanly (primarily for test isolation).
  reset: () => set({ ...INITIAL_NAVIGATION_STATE }),
}));
