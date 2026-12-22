/**
 * Orchestrates top-level desktop shell state: first-launch onboarding gating, workspace/thread
 * selection, pane visibility, runtime side-effect bridges, and active thread projection sync.
 * Keeps `App.tsx` focused strictly on layout composition and view mounting.
 */

import type { ProviderCapabilities, Thread, Workspace } from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useThreadProjection } from "@/agent/projection";
import {
  isInitialOnboardingProbing,
  shouldShowFirstLaunchOnboarding,
  useProviderInstances,
} from "@/features/providers";
import { useTerminalStore } from "@/features/terminal";
import {
  useActiveThread,
  useActiveWorkspaceSync,
  useArchivedThreadsQuery,
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspace";
import { useWorkspaceGitSync } from "@/features/workspace/git";
import { useWorkspaceFileExternalSync } from "@/features/workspace/pane";
import { deriveExecutionRootContext } from "@/lib/executionRoot";
import {
  computeShellPaneVisibility,
  type ShellView,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
  useThreadNavigationStore,
} from "@/state";
import { useShellRuntime } from "./lifecycle";
import { useNarrowViewportAutoCollapse } from "./useNarrowViewportAutoCollapse";

// Indexes provider capabilities by instance identifier for quick stage lookup.
function buildProviderCapabilitiesMap(
  instances: ReturnType<typeof useProviderInstances>["instances"],
): Readonly<Record<string, ProviderCapabilities>> {
  const map: Record<string, ProviderCapabilities> = {};
  for (const entry of instances) {
    map[entry.instance.id] = entry.capabilities;
  }
  return map;
}

// Resolves the thread-bound workspace and fallback side-pane workspace for the active stage.
function resolveStageWorkspaces(
  workspaces: readonly Workspace[],
  activeThread: Thread | null,
  activeWorkspaceId: string | null,
): {
  activeThreadWorkspace: Workspace | null;
  activeSidePaneWorkspace: Workspace | null;
} {
  const activeThreadWorkspace: Workspace | null = activeThread
    ? (workspaces.find(
        (ws) =>
          ws.id === activeThread.workspaceId ||
          ws.path === activeThread.workspace,
      ) ?? null)
    : null;
  const activeSidePaneWorkspace: Workspace | null =
    activeThreadWorkspace ??
    workspaces.find((ws) => ws.id === activeWorkspaceId) ??
    null;
  return { activeThreadWorkspace, activeSidePaneWorkspace };
}

// Wraps terminal drawer toggling with fresh refs so keyboard/menu callbacks stay referentially stable.
function useStageTerminalToggle(
  activeExecutionRoot: ReturnType<typeof deriveExecutionRootContext>,
  canShowSidePane: boolean,
) {
  const toggleTerminalDrawer = useTerminalStore(
    (state) => state.toggleDrawerForRoot,
  );
  const activeExecutionRootRef = useRef(activeExecutionRoot);
  activeExecutionRootRef.current = activeExecutionRoot;
  const canShowTerminalRef = useRef(canShowSidePane);
  canShowTerminalRef.current = canShowSidePane;

  return useCallback(() => {
    if (!canShowTerminalRef.current) return;
    void toggleTerminalDrawer(activeExecutionRootRef.current);
  }, [toggleTerminalDrawer]);
}

// Derives first-launch onboarding engagement state from hydrated settings and provider readiness.
function useShellOnboardingState(
  hydrated: boolean,
  onboardingDismissed: boolean,
  orderedConfigs: ReturnType<typeof useProviderInstances>["orderedConfigs"],
  readinessMap: ReturnType<typeof useProviderInstances>["readinessMap"],
) {
  const [onboardingEngaged, setOnboardingEngaged] = useState(false);

  const initialProbing = isInitialOnboardingProbing({
    hydrated,
    onboardingDismissed,
    instances: orderedConfigs,
    readinessMap,
  });
  const needsOnboarding = shouldShowFirstLaunchOnboarding({
    hydrated,
    onboardingDismissed,
    instances: orderedConfigs,
    readinessMap,
  });

  useEffect(() => {
    if (onboardingDismissed) {
      setOnboardingEngaged(false);
    } else if (needsOnboarding) {
      setOnboardingEngaged(true);
    }
  }, [needsOnboarding, onboardingDismissed]);

  const showOnboarding =
    !onboardingDismissed && (needsOnboarding || onboardingEngaged);

  return {
    initialProbing,
    onboardingEngaged,
    showOnboarding,
  };
}

// Synchronizes the single active runtime thread projection with the currently visible stage.
function useProjectedStageThread(
  activeView: ShellView,
  showOnboarding: boolean,
  activeThread: Thread | null,
) {
  const stageForceClear = activeView !== "home" || showOnboarding;
  const activeThreadId = activeThread ? activeThread.id : null;
  const subscribedThreadId = !stageForceClear ? activeThreadId : null;

  useEffect(() => {
    useThreadNavigationStore
      .getState()
      .syncStageThread(subscribedThreadId, { forceClear: stageForceClear });
  }, [stageForceClear, subscribedThreadId]);

  // Prunes stale subagent tabs only when the active thread itself changes, preserving tabs across Settings visits.
  useEffect(() => {
    useLayoutStore.getState().pruneSubagentTabsForThread(activeThreadId);
  }, [activeThreadId]);

  const activeThreadProjection = useThreadProjection(subscribedThreadId);
  const projectedActiveThread =
    activeThreadProjection?.snapshot?.thread ?? activeThread;

  return {
    subscribedThreadId,
    activeThreadProjection,
    projectedActiveThread,
  };
}

// Resolves active workspace, pane visibility, runtime subscriptions, and thread projection for `App`.
export function useAppShellStage() {
  const hydrated = useSettingsStore((state) => state.hydrated);
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const onboardingDismissed = useSettingsStore(
    (state) => state.settings.onboardingDismissed,
  );
  const activeView = useNavigationStore((state) => state.activeView);
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const sidebarOpen = useLayoutStore((state) => state.sidebarOpen);
  const sidePaneOpen = useLayoutStore((state) => state.sidePaneOpen);
  const terminalDrawerOpen = useTerminalStore((state) => state.drawerOpen);
  const threadSearchOpen = useThreadNavigationStore(
    (state) => state.searchOpen,
  );
  const toggleThreadSearch = useThreadNavigationStore(
    (state) => state.toggleSearch,
  );

  const { workspaces } = useWorkspacesQuery();
  const { threads } = useThreadsQuery();
  const { archivedThreads } = useArchivedThreadsQuery();
  const activeThread = useActiveThread(threads, archivedThreads);
  useActiveWorkspaceSync(workspaces);

  const { instances, orderedConfigs, readinessMap } = useProviderInstances();
  const providerCapabilitiesByInstance = useMemo(
    () => buildProviderCapabilitiesMap(instances),
    [instances],
  );

  const { initialProbing, onboardingEngaged, showOnboarding } =
    useShellOnboardingState(
      hydrated,
      onboardingDismissed,
      orderedConfigs,
      readinessMap,
    );
  const { canShowSidePane, showRightSidePane, showTerminalDrawer } =
    computeShellPaneVisibility({
      activeView,
      showOnboarding,
      initialProbing,
      onboardingEngaged,
      sidePaneOpen,
      terminalDrawerOpen,
    });

  const projection = useProjectedStageThread(
    activeView,
    showOnboarding,
    activeThread,
  );
  const { activeThreadWorkspace, activeSidePaneWorkspace } =
    resolveStageWorkspaces(workspaces, activeThread, activeWorkspaceId);

  const activeExecutionRoot = useMemo(
    () =>
      deriveExecutionRootContext({
        workspace: activeSidePaneWorkspace,
        thread: projection.projectedActiveThread,
      }),
    [activeSidePaneWorkspace, projection.projectedActiveThread],
  );
  const handleToggleTerminal = useStageTerminalToggle(
    activeExecutionRoot,
    canShowSidePane,
  );

  useShellRuntime({
    activeExecutionRoot,
    canShowTerminal: canShowSidePane,
  });
  useNarrowViewportAutoCollapse();
  const { gitStatusByPath } = useWorkspaceGitSync(activeExecutionRoot);
  useWorkspaceFileExternalSync(activeExecutionRoot);

  return {
    platform,
    activeView,
    sidebarOpen,
    initialProbing,
    onboardingEngaged,
    showOnboarding,
    providerCapabilitiesByInstance,
    canShowSidePane,
    showRightSidePane,
    showTerminalDrawer,
    activeThread,
    activeThreadWorkspace,
    activeSidePaneWorkspace,
    activeExecutionRoot,
    gitStatusByPath,
    threadSearchOpen,
    toggleThreadSearch,
    handleToggleTerminal,
    ...projection,
  };
}
