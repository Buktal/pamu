/**
 * Orchestrates top-level desktop shell state: first-launch onboarding gating, workspace/thread
 * selection, pane visibility, runtime side-effect bridges, and active thread projection sync.
 * Keeps `DesktopShell.tsx` focused strictly on layout composition and view mounting.
 */

import type { ProviderCapabilities, Thread, Workspace } from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import {
  threadProjectionStore,
  useThreadStructuralProjection,
} from "@/agent/projection";
import {
  isInitialOnboardingProbing,
  shouldShowFirstLaunchOnboarding,
  useProviderInstances,
  useStartupModelCatalogPrefetch,
} from "@/features/providers/status";
import { useTerminalStore } from "@/features/terminal/terminalStore";
import { useWorkspaceFileExternalSync } from "@/features/workspace/file-preview";
import { useWorkspaceGitSync } from "@/features/workspace/git";
import {
  useActiveThread,
  useActiveWorkspaceSync,
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspace/useWorkspaces";
import {
  deriveExecutionRootContext,
  normalizeExecutionRootPathKey,
} from "@/lib/executionRoot";
import {
  computeShellPaneVisibility,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import { useShellRuntime } from "./lifecycle/shellRuntime";
import {
  resolveWindowTitleContext,
  useWindowTitleSync,
} from "./lifecycle/windowAttentionSync";
import { useNarrowViewportAutoCollapse } from "./useNarrowViewportAutoCollapse";

const EMPTY_ARCHIVED_THREADS: readonly Thread[] = [];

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
          normalizeExecutionRootPathKey(ws.path) ===
            normalizeExecutionRootPathKey(activeThread.workspace),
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

// Coordinates shell-level background prefetching, runtime subscriptions, window title sync, git sync, and external file sync.
function useShellExecutionRootEffects(params: {
  instances: ReturnType<typeof useProviderInstances>["instances"];
  hydrated: boolean;
  workspacesReady: boolean;
  activeView: ReturnType<typeof useNavigationStore.getState>["activeView"];
  showOnboarding: boolean;
  projectedActiveThread: Thread | null;
  activeThreadWorkspace: Workspace | null;
  activeSidePaneWorkspace: Workspace | null;
  activeExecutionRoot: ReturnType<typeof deriveExecutionRootContext>;
  canShowSidePane: boolean;
}) {
  const {
    instances,
    hydrated,
    workspacesReady,
    activeView,
    showOnboarding,
    projectedActiveThread,
    activeThreadWorkspace,
    activeSidePaneWorkspace,
    activeExecutionRoot,
    canShowSidePane,
  } = params;
  useStartupModelCatalogPrefetch({
    instances,
    hydrated,
    workspacesReady,
    workspacePath:
      activeExecutionRoot?.executionPath ??
      activeSidePaneWorkspace?.path ??
      null,
  });
  const handleToggleTerminal = useStageTerminalToggle(
    activeExecutionRoot,
    canShowSidePane,
  );
  useShellRuntime({
    activeExecutionRoot,
    canShowTerminal: canShowSidePane,
  });
  useWindowTitleSync(
    resolveWindowTitleContext({
      activeView,
      showOnboarding,
      activeThread: projectedActiveThread,
      activeWorkspace: activeThreadWorkspace,
    }),
  );
  useNarrowViewportAutoCollapse();
  const { gitStatusByPath } = useWorkspaceGitSync(activeExecutionRoot);
  useWorkspaceFileExternalSync(activeExecutionRoot);
  return { handleToggleTerminal, gitStatusByPath };
}

// Reactively tracks whether `threadId` currently owns an active projection stream slot.
function useThreadHasActiveStream(threadId: string | null): boolean {
  return useStore(threadProjectionStore, (state) =>
    Boolean(threadId && state.activeStreamIds[threadId]),
  );
}

// Subscribes to structural thread projection and active stream state for the current stage thread.
function useShellStageThreadState(
  stageThreadId: string | null,
  threads: readonly Thread[],
) {
  const activeThreadProjection = useThreadStructuralProjection(stageThreadId);
  const activeThreadHasStream = useThreadHasActiveStream(stageThreadId);
  const projectedThread = activeThreadProjection?.snapshot?.thread ?? null;
  const projectedArchivedThreads = useMemo(
    () => (projectedThread ? [projectedThread] : EMPTY_ARCHIVED_THREADS),
    [projectedThread],
  );
  const activeThread = useActiveThread(threads, projectedArchivedThreads);
  const projectedActiveThread = projectedThread ?? activeThread;
  return {
    activeThreadProjection,
    activeThreadHasStream,
    activeThread,
    projectedActiveThread,
  };
}

// Reads top-level shell settings, navigation, layout, and terminal drawer state slices.
function useShellStageStoreSelectors() {
  const hydrated = useSettingsStore((state) => state.hydrated);
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const onboardingDismissed = useSettingsStore(
    (state) => state.settings.onboardingDismissed,
  );
  const activeView = useNavigationStore((state) => state.activeView);
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  const threadStageMode = useNavigationStore((state) => state.threadStageMode);
  const setThreadStageMode = useNavigationStore(
    (state) => state.setThreadStageMode,
  );
  const sidebarOpen = useLayoutStore((state) => state.sidebarOpen);
  const sidePaneOpen = useLayoutStore((state) => state.sidePaneOpen);
  const terminalDrawerOpen = useTerminalStore((state) => state.drawerOpen);
  const threadSearchOpen = useNavigationStore((state) => state.searchOpen);
  const toggleThreadSearch = useNavigationStore((state) => state.toggleSearch);
  return {
    hydrated,
    platform,
    onboardingDismissed,
    activeView,
    activeWorkspaceId,
    activeThreadId,
    threadStageMode,
    setThreadStageMode,
    sidebarOpen,
    sidePaneOpen,
    terminalDrawerOpen,
    threadSearchOpen,
    toggleThreadSearch,
  };
}

// Resolves active workspace, pane visibility, runtime subscriptions, and SessionStage projection for `App`.
export function useAppShellStage() {
  const {
    hydrated,
    platform,
    onboardingDismissed,
    activeView,
    activeWorkspaceId,
    activeThreadId,
    threadStageMode,
    setThreadStageMode,
    sidebarOpen,
    sidePaneOpen,
    terminalDrawerOpen,
    threadSearchOpen,
    toggleThreadSearch,
  } = useShellStageStoreSelectors();

  const { workspaces, isLoading: workspacesLoading } = useWorkspacesQuery();
  const { threads } = useThreadsQuery();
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

  // Prunes stale dynamic side-pane tabs only when the active thread itself changes, preserving tabs across Settings visits.
  useEffect(() => {
    useLayoutStore.getState().pruneDynamicTabsForThread(activeThreadId);
  }, [activeThreadId]);

  const stageThreadId =
    activeView === "home" && !showOnboarding ? activeThreadId : null;
  const {
    activeThreadProjection,
    activeThreadHasStream,
    activeThread,
    projectedActiveThread,
  } = useShellStageThreadState(stageThreadId, threads);
  const { activeThreadWorkspace, activeSidePaneWorkspace } =
    resolveStageWorkspaces(
      workspaces,
      projectedActiveThread,
      activeWorkspaceId,
    );

  const activeExecutionRoot = useMemo(
    () =>
      deriveExecutionRootContext({
        workspace: activeSidePaneWorkspace,
        thread: projectedActiveThread,
      }),
    [activeSidePaneWorkspace, projectedActiveThread],
  );
  const { handleToggleTerminal, gitStatusByPath } =
    useShellExecutionRootEffects({
      instances,
      hydrated,
      workspacesReady: !workspacesLoading,
      activeView,
      showOnboarding,
      projectedActiveThread,
      activeThreadWorkspace,
      activeSidePaneWorkspace,
      activeExecutionRoot,
      canShowSidePane,
    });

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
    stageThreadId,
    activeThread,
    activeThreadProjection,
    activeThreadHasStream,
    projectedActiveThread,
    activeThreadWorkspace,
    activeSidePaneWorkspace,
    activeExecutionRoot,
    gitStatusByPath,
    threadStageMode,
    setThreadStageMode,
    threadSearchOpen,
    toggleThreadSearch,
    handleToggleTerminal,
  };
}
