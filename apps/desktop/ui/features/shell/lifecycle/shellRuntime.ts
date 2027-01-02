/**
 * App-shell runtime controller coordinating startup hydration, host event subscriptions
 * (auto-updater, exit lifecycle, native menu, OS theme sync), turn-metadata query invalidation,
 * unified modal-predicate registration, and global shell shortcut bindings.
 * Keeps `DesktopShell.tsx` strictly focused on layout composition and view mounting.
 */

import type { Thread, Workspace } from "@pamu/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { threadProjectionStore } from "@/agent/projection";
import {
  requestAppExit,
  subscribeMenuActions,
  subscribeProviderAuthChanged,
  subscribeThreadsAutoArchived,
  subscribeWorkspaceLaunchRequested,
  takePendingWorkspaceLaunch,
} from "@/agent/shell";
import { notifyMainWindowReady } from "@/agent/startup";
import { useUpdaterStore } from "@/features/settings/updater/updaterStore";
import {
  type TerminalExecutionRootRef,
  useTerminalStore,
} from "@/features/terminal/terminalStore";
import {
  openWorkspaceFromCli,
  THREADS_QUERY_KEY,
} from "@/features/workspace/workspaceCommands";
import { groupThreadsByWorkspace } from "@/features/workspace/workspaceUtils";
import i18n, { applyLanguagePreference } from "@/i18n";
import { attachAsyncSubscription } from "@/lib/asyncSubscription";
import { appQueryClient } from "@/lib/queryClient";
import { appShortcutRegistry, type ShortcutRegistry } from "@/lib/shortcuts";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  appToast,
  isBlockingModalOpen,
  MAX_OPEN_FILE_TABS,
  PROVIDER_CATALOG_QUERY_PREFIX,
  providerProbeQueryKey,
  subscribeSettingsThemeSync,
  useDialogStore,
  useDraftStore,
  useLayoutStore,
  useLifecycleStore,
  useNavigationStore,
  useSettingsStore,
  useThreadActivityStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";
import { subscribeDeepLinks } from "./deepLinkCoordinator";
import { bootShellLifecycle } from "./shellLifecycleCoordinator";
import { startThreadActivityCoordinator } from "./threadActivityCoordinator";
import {
  subscribeHostWakeClockSync,
  subscribeUnreadBadgeSync,
} from "./windowAttentionSync";

export interface RegisterGlobalShellShortcutsParams {
  registry?: ShortcutRegistry;
  canShowTerminal: () => boolean;
  getActiveExecutionRoot: () => TerminalExecutionRootRef | null;
  getCachedThreads?: () => readonly Thread[] | undefined;
  getCachedWorkspaces?: () => readonly Workspace[] | undefined;
  onRequestExit?: () => Promise<void>;
}

// Resolves the previous or next non-archived thread in sidebar visual order with wrap-around.
function resolveAdjacentActiveThread(
  threads: readonly Thread[] | undefined,
  workspaces: readonly Workspace[] | undefined,
  activeThreadId: string | null,
  direction: -1 | 1,
): Thread | null {
  const activeThreads = (threads ?? []).filter(
    (thread) => thread.archivedAt === null,
  );
  if (activeThreads.length === 0) return null;
  const orderedThreads =
    workspaces && workspaces.length > 0
      ? (() => {
          const grouped = groupThreadsByWorkspace(
            [...workspaces],
            activeThreads,
            "",
          );
          return [
            ...grouped.groups.flatMap((group) => group.threads),
            ...grouped.unmatchedThreads,
          ];
        })()
      : activeThreads;
  const currentIndex = activeThreadId
    ? orderedThreads.findIndex((thread) => thread.id === activeThreadId)
    : -1;
  if (currentIndex === -1) {
    return direction === 1
      ? orderedThreads[0]
      : orderedThreads[orderedThreads.length - 1];
  }
  if (orderedThreads.length < 2) return null;
  const nextIndex =
    (currentIndex + direction + orderedThreads.length) % orderedThreads.length;
  return orderedThreads[nextIndex] ?? null;
}

// Registers all global shell-level shortcut actions on `registry` and returns a single cleanup disposer.
export function registerGlobalShellShortcuts(
  params: RegisterGlobalShellShortcutsParams,
): () => void {
  const registry = params.registry ?? appShortcutRegistry;
  const requestExit = params.onRequestExit ?? requestAppExit;
  const getCachedThreads =
    params.getCachedThreads ??
    (() => appQueryClient.getQueryData<Thread[]>(THREADS_QUERY_KEY));
  const getCachedWorkspaces =
    params.getCachedWorkspaces ??
    (() => appQueryClient.getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY));

  const switchAdjacentThread = (direction: -1 | 1): boolean | undefined => {
    const nav = useNavigationStore.getState();
    if (nav.activeView !== "home") return false;
    const target = resolveAdjacentActiveThread(
      getCachedThreads(),
      getCachedWorkspaces(),
      nav.activeThreadId,
      direction,
    );
    if (!target) return false;
    nav.selectThread(target.id, target.workspaceId);
    return undefined;
  };

  const navigateThreadHistory = (direction: -1 | 1): boolean | undefined => {
    const nav = useNavigationStore.getState();
    if (nav.activeView !== "home") return false;
    const availableThreads = getCachedThreads();
    const options = availableThreads ? { availableThreads } : undefined;
    const targetId =
      direction === -1
        ? nav.navigateThreadBack(options)
        : nav.navigateThreadForward(options);
    return targetId === null ? false : undefined;
  };

  const disposers: Array<() => void> = [
    registry.register("new-thread", () => {
      useNavigationStore.getState().startNewThread();
    }),
    registry.register("search-threads", () => {
      const dialogs = useDialogStore.getState();
      dialogs.setCommandPaletteOpen(!dialogs.commandPaletteOpen);
    }),
    registry.register("previous-thread", () => switchAdjacentThread(-1)),
    registry.register("next-thread", () => switchAdjacentThread(1)),
    registry.register("navigate-thread-back", () => navigateThreadHistory(-1)),
    registry.register("navigate-thread-forward", () =>
      navigateThreadHistory(1),
    ),
    registry.register("toggle-sidebar", () => {
      useLayoutStore
        .getState()
        .toggleSidebarForView(useNavigationStore.getState().activeView);
    }),
    registry.register("toggle-side-pane", () => {
      useLayoutStore.getState().toggleSidePane();
    }),
    registry.register("reopen-closed-side-pane-tab", () => {
      if (useNavigationStore.getState().activeView !== "home") return false;
      const outcome = useLayoutStore.getState().reopenLastClosedSidePaneTab();
      if (outcome === "missing") return false;
      if (outcome === "limit_reached") {
        appToast.error(
          i18n.t("files.dirtyTabLimitReached", { max: MAX_OPEN_FILE_TABS }),
        );
      }
      return undefined;
    }),
    registry.register("toggle-terminal", () => {
      if (!params.canShowTerminal()) return false;
      void useTerminalStore
        .getState()
        .toggleDrawerForRoot(params.getActiveExecutionRoot());
    }),
    registry.register("open-settings", () => {
      useNavigationStore.getState().setActiveView("settings");
    }),
    registry.register("zoom-in", () => {
      void useSettingsStore.getState().adjustUiZoom(10);
    }),
    registry.register("zoom-out", () => {
      void useSettingsStore.getState().adjustUiZoom(-10);
    }),
    registry.register("zoom-reset", () => {
      void useSettingsStore.getState().resetUiZoom();
    }),
    registry.register(
      "quit-app",
      () => {
        void useDraftStore
          .getState()
          .flushAllPendingDrafts()
          .finally(() => {
            void requestExit();
          });
      },
      { scope: "global", allowWhenModalOpen: true },
    ),
    registry.register(
      "close-view",
      () => {
        const nav = useNavigationStore.getState();
        if (nav.activeView === "home") {
          return false;
        }
        nav.setActiveView("home");
      },
      { scope: "global", allowWhenModalOpen: false },
    ),
  ];

  return () => {
    for (const dispose of disposers) dispose();
  };
}

// Subscribes to native desktop menu actions (`open-settings`, `open-about`, `toggle-sidebar`).
export function subscribeHostMenuActions(): () => void {
  return attachAsyncSubscription((isActive) =>
    subscribeMenuActions((action) => {
      if (!isActive() || isBlockingModalOpen()) return;
      if (action === "open-settings") {
        useNavigationStore.getState().setActiveView("settings");
      } else if (action === "open-about") {
        useDialogStore.getState().setAboutOpen(true);
      } else if (action === "toggle-sidebar") {
        useLayoutStore
          .getState()
          .toggleSidebarForView(useNavigationStore.getState().activeView);
      }
    }),
  );
}

// Registers the single global provider-auth change listener that invalidates probe and catalog caches.
export function subscribeProviderAuthInvalidation(
  queryClient: Pick<ReturnType<typeof useQueryClient>, "invalidateQueries">,
): () => void {
  return attachAsyncSubscription((isActive) =>
    subscribeProviderAuthChanged((event) => {
      if (!isActive()) return;
      void queryClient.invalidateQueries({
        queryKey: providerProbeQueryKey(event.instanceId),
      });
      void queryClient.invalidateQueries({
        queryKey: PROVIDER_CATALOG_QUERY_PREFIX,
      });
    }),
  );
}

// Synchronizes i18next locale and document lang with `useSettingsStore.settings.language` and returns a disposer.
export function subscribeSettingsLanguageSync(): () => void {
  applyLanguagePreference(useSettingsStore.getState().settings.language);
  return useSettingsStore.subscribe((next, prev) => {
    if (next.settings.language !== prev.settings.language) {
      applyLanguagePreference(next.settings.language);
    }
  });
}

// Subscribes to background auto-archive notifications to refresh lists, clear ephemeral state, and reconcile projections.
export function subscribeThreadsAutoArchivedInvalidation(
  queryClient: Pick<ReturnType<typeof useQueryClient>, "invalidateQueries">,
): () => void {
  return attachAsyncSubscription((isActive) =>
    subscribeThreadsAutoArchived((event) => {
      if (!isActive()) return;
      const activityStore = useThreadActivityStore.getState();
      const draftStore = useDraftStore.getState();
      const projectionStore = threadProjectionStore.getState();
      const toSync: string[] = [];
      for (const threadId of event.threadIds) {
        activityStore.clearThreadActivity(threadId);
        draftStore.clearThreadEphemeralState(threadId);
        if (projectionStore.hasActiveStream(threadId)) {
          toSync.push(threadId);
        } else if (threadId in projectionStore.projections) {
          void projectionStore.evictThread(threadId);
        }
      }
      for (const threadId of toSync) {
        void projectionStore.syncThreadSnapshot(threadId);
      }
      void queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
      void queryClient.invalidateQueries({
        queryKey: ARCHIVED_THREADS_QUERY_KEY,
      });
      void queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
    }),
  );
}

// Subscribes to host-validated CLI workspace launches (`pamu .` / `<dir>`) and consumes any buffered cold-start target.
export function subscribeCliWorkspaceLaunches(
  queryClient: ReturnType<typeof useQueryClient>,
): () => void {
  return attachAsyncSubscription(async (isActive) => {
    const unlisten = await subscribeWorkspaceLaunchRequested((event) => {
      if (!isActive()) return;
      void openWorkspaceFromCli(event.path, { queryClient });
    });
    if (isActive()) {
      // Host `.take()` consumes the cold-start target atomically, so finish routing even across StrictMode unmount.
      void takePendingWorkspaceLaunch()
        .then((pending) => {
          if (pending) {
            void openWorkspaceFromCli(pending.path, { queryClient });
          }
        })
        .catch((error: unknown) => {
          appToast.errorFromUnknown(error, "errors.registerWorkspaceFailed");
        });
    }
    return unlisten;
  });
}

// Invalidates active sidebar thread queries without re-querying archived threads on turn metadata changes.
export function subscribeThreadMetadataInvalidation(
  queryClient: Pick<ReturnType<typeof useQueryClient>, "invalidateQueries">,
): () => void {
  return threadProjectionStore.getState().subscribeMetadataChanges(() => {
    void queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
  });
}

// Mounts startup hydration, host subscriptions, query invalidation, modal predicates, and the single shortcut listener.
export function useShellRuntime(params: {
  activeExecutionRoot: TerminalExecutionRootRef | null;
  canShowTerminal: boolean;
}): void {
  const queryClient = useQueryClient();
  const queryClientRef = useRef(queryClient);
  queryClientRef.current = queryClient;
  const activeExecutionRootRef = useRef(params.activeExecutionRoot);
  activeExecutionRootRef.current = params.activeExecutionRoot;
  const canShowTerminalRef = useRef(params.canShowTerminal);
  canShowTerminalRef.current = params.canShowTerminal;

  // Hydrates settings, recovery, and updater once on startup and attaches host event listeners.
  useEffect(() => {
    notifyMainWindowReady();
    void useSettingsStore.getState().bootstrap();
    void useLifecycleStore.getState().loadStartupRecovery();
    void useUpdaterStore.getState().hydrate();

    const asyncDisposers: Array<() => void> = [
      attachAsyncSubscription(() => useUpdaterStore.getState().subscribe()),
      attachAsyncSubscription(() => useLifecycleStore.getState().subscribe()),
    ];

    const stopShellLifecycle = bootShellLifecycle();
    const stopThemeSync = subscribeSettingsThemeSync();
    const stopLanguageSync = subscribeSettingsLanguageSync();
    const stopMenu = subscribeHostMenuActions();
    const stopProviderAuth = subscribeProviderAuthInvalidation(
      queryClientRef.current,
    );
    const stopAutoArchived = subscribeThreadsAutoArchivedInvalidation(
      queryClientRef.current,
    );
    const stopUnreadBadgeSync = subscribeUnreadBadgeSync();
    const stopHostWakeClockSync = subscribeHostWakeClockSync();
    const stopWorkspaceLaunches = subscribeCliWorkspaceLaunches(
      queryClientRef.current,
    );
    const stopDeepLinks = subscribeDeepLinks(queryClientRef.current);
    const invalidateThreads = () => {
      void queryClientRef.current.invalidateQueries({
        queryKey: THREADS_QUERY_KEY,
      });
    };
    const stopActivityCoordinator = startThreadActivityCoordinator({
      getCachedThreads: () =>
        queryClientRef.current.getQueryData<Thread[]>(THREADS_QUERY_KEY),
      onBackgroundThreadDiscovered: invalidateThreads,
      onBackgroundThreadSettled: invalidateThreads,
    });
    const handleFlushAllDrafts = () => {
      void useDraftStore.getState().flushAllPendingDrafts();
    };
    window.addEventListener("blur", handleFlushAllDrafts);
    window.addEventListener("pagehide", handleFlushAllDrafts);
    const stopShortcuts = registerGlobalShellShortcuts({
      canShowTerminal: () => canShowTerminalRef.current,
      getActiveExecutionRoot: () => activeExecutionRootRef.current,
      getCachedThreads: () =>
        queryClientRef.current.getQueryData<Thread[]>(THREADS_QUERY_KEY),
      getCachedWorkspaces: () =>
        queryClientRef.current.getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY),
    });
    const stopWindowKeydown = appShortcutRegistry.attachWindowListener(() => {
      const { hostInfo, settings } = useSettingsStore.getState();
      return {
        platform: hostInfo.platform,
        modalOpen: isBlockingModalOpen(),
        shortcutOverrides: settings.shortcutOverrides,
      };
    });

    return () => {
      for (const dispose of asyncDisposers) dispose();
      stopShellLifecycle();
      stopThemeSync();
      stopLanguageSync();
      stopMenu();
      stopProviderAuth();
      stopAutoArchived();
      stopUnreadBadgeSync();
      stopHostWakeClockSync();
      stopWorkspaceLaunches();
      stopDeepLinks();
      stopActivityCoordinator();
      window.removeEventListener("blur", handleFlushAllDrafts);
      window.removeEventListener("pagehide", handleFlushAllDrafts);
      stopShortcuts();
      stopWindowKeydown();
    };
  }, []);

  // Refreshes sidebar thread titles, recency order, and native session bindings when turns change.
  useEffect(() => {
    return subscribeThreadMetadataInvalidation(queryClient);
  }, [queryClient]);
}
