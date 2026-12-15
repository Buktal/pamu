/**
 * App-shell runtime controller coordinating startup hydration, host event subscriptions
 * (auto-updater, exit lifecycle, native menu, OS theme sync), turn-metadata query invalidation,
 * unified modal-predicate registration, and global shell shortcut bindings.
 * Keeps `App.tsx` strictly focused on layout composition and view mounting.
 */

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { threadProjectionStore } from "@/agent/projection";
import { requestAppExit, subscribeMenuActions } from "@/agent/shell";
import { notifyMainWindowReady } from "@/agent/startup";
import { useUpdaterStore } from "@/features/settings/updater/updaterStore";
import {
  type TerminalExecutionRootRef,
  useTerminalStore,
} from "@/features/terminal/terminalStore";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  THREADS_QUERY_KEY,
} from "@/features/workspace";
import i18n, { applyLanguagePreference } from "@/i18n";
import { appShortcutRegistry, type ShortcutRegistry } from "@/lib/shortcuts";
import {
  isBlockingModalOpen,
  notifyUnfocusedThreadEvent,
  subscribeSettingsThemeSync,
  useDialogStore,
  useDraftStore,
  useLayoutStore,
  useLifecycleStore,
  useNavigationStore,
  useSettingsStore,
  useThreadActivityStore,
} from "@/state";

export interface RegisterGlobalShellShortcutsParams {
  registry?: ShortcutRegistry;
  canShowTerminal: () => boolean;
  getActiveExecutionRoot: () => TerminalExecutionRootRef | null;
  onRequestExit?: () => Promise<void>;
}

// Registers all global shell-level shortcut actions on `registry` and returns a single cleanup disposer.
export function registerGlobalShellShortcuts(
  params: RegisterGlobalShellShortcutsParams,
): () => void {
  const registry = params.registry ?? appShortcutRegistry;
  const requestExit = params.onRequestExit ?? requestAppExit;
  const disposers: Array<() => void> = [
    registry.register("new-task", () => {
      useNavigationStore.getState().startNewTask();
    }),
    registry.register("search-threads", () => {
      const dialogs = useDialogStore.getState();
      dialogs.setSearchDialogOpen(!dialogs.searchDialogOpen);
    }),
    registry.register("toggle-sidebar", () => {
      useLayoutStore.getState().toggleSidebar();
    }),
    registry.register("toggle-side-pane", () => {
      useLayoutStore.getState().toggleSidePane();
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
        if (nav.activeView !== "settings") {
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
  let active = true;
  let unlisten: (() => void) | null = null;
  void subscribeMenuActions((action) => {
    if (!active) return;
    if (action === "open-settings") {
      useNavigationStore.getState().setActiveView("settings");
    } else if (action === "open-about") {
      useDialogStore.getState().setAboutOpen(true);
    } else if (action === "toggle-sidebar") {
      useLayoutStore.getState().toggleSidebar();
    }
  }).then(
    (dispose) => {
      if (active) {
        unlisten = dispose;
      } else {
        dispose();
      }
    },
    () => {},
  );
  return () => {
    active = false;
    unlisten?.();
  };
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

// Mounts startup hydration, host subscriptions, query invalidation, modal predicates, and the single shortcut listener.
export function useShellRuntime(params: {
  activeExecutionRoot: TerminalExecutionRootRef | null;
  canShowTerminal: boolean;
}): void {
  const queryClient = useQueryClient();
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

    let active = true;
    const asyncDisposers: Array<() => void> = [];
    // Tracks each async subscription independently so fast disposers run immediately on unmount.
    const attachAsync = (subscription: Promise<() => void>) => {
      void subscription.then(
        (dispose) => {
          if (active) {
            asyncDisposers.push(dispose);
          } else {
            dispose();
          }
        },
        () => {},
      );
    };
    attachAsync(useUpdaterStore.getState().subscribe());
    attachAsync(useLifecycleStore.getState().subscribe());

    const stopThemeSync = subscribeSettingsThemeSync();
    const stopLanguageSync = subscribeSettingsLanguageSync();
    const stopMenu = subscribeHostMenuActions();
    const stopActivitySync = threadProjectionStore.subscribe((next, prev) => {
      const nav = useNavigationStore.getState();
      const viewedThreadId =
        nav.activeView === "home" ? nav.activeThreadId : null;
      const focused =
        typeof document !== "undefined" ? document.hasFocus() : true;
      const activity = useThreadActivityStore.getState();
      for (const [threadId, entry] of Object.entries(next.projections)) {
        if (!entry.snapshot || entry === prev.projections[threadId]) continue;
        const { notify } = activity.syncProjectionSnapshot(
          threadId,
          entry.snapshot,
          viewedThreadId,
          focused,
        );
        if (!notify) continue;
        const threadTitle =
          entry.snapshot.thread.title ??
          i18n.t("sidebar.newThreadFallbackTitle", {
            provider: entry.snapshot.thread.provider.provider,
          });
        void notifyUnfocusedThreadEvent({
          kind: notify,
          title: i18n.t(
            notify === "approval"
              ? "sidebar.notifyApprovalTitle"
              : "sidebar.notifyCompletedTitle",
          ),
          body: i18n.t(
            notify === "approval"
              ? "sidebar.notifyApprovalBody"
              : "sidebar.notifyCompletedBody",
            { title: threadTitle },
          ),
        });
      }
    });
    const stopUnreadClear = useNavigationStore.subscribe((next) => {
      if (next.activeView === "home" && next.activeThreadId) {
        useThreadActivityStore.getState().markThreadViewed(next.activeThreadId);
      }
    });
    const stopDeletedActivityClear = useDraftStore.subscribe((next, prev) => {
      if (
        next.lastClearedThread &&
        next.lastClearedThread !== prev.lastClearedThread
      ) {
        useThreadActivityStore
          .getState()
          .clearThreadActivity(next.lastClearedThread.threadId);
      }
    });
    const handleWindowFocus = () => {
      const nav = useNavigationStore.getState();
      if (nav.activeView === "home" && nav.activeThreadId) {
        useThreadActivityStore.getState().markThreadViewed(nav.activeThreadId);
      }
    };
    const handleFlushAllDrafts = () => {
      void useDraftStore.getState().flushAllPendingDrafts();
    };
    window.addEventListener("focus", handleWindowFocus);
    window.addEventListener("blur", handleFlushAllDrafts);
    window.addEventListener("pagehide", handleFlushAllDrafts);
    const stopShortcuts = registerGlobalShellShortcuts({
      canShowTerminal: () => canShowTerminalRef.current,
      getActiveExecutionRoot: () => activeExecutionRootRef.current,
    });
    const stopWindowKeydown = appShortcutRegistry.attachWindowListener(() => ({
      platform: useSettingsStore.getState().hostInfo.platform,
      modalOpen: isBlockingModalOpen(),
    }));

    return () => {
      active = false;
      for (const dispose of asyncDisposers) dispose();
      stopThemeSync();
      stopLanguageSync();
      stopMenu();
      stopActivitySync();
      stopUnreadClear();
      stopDeletedActivityClear();
      window.removeEventListener("focus", handleWindowFocus);
      window.removeEventListener("blur", handleFlushAllDrafts);
      window.removeEventListener("pagehide", handleFlushAllDrafts);
      stopShortcuts();
      stopWindowKeydown();
    };
  }, []);

  // Refreshes sidebar thread titles, recency order, storage quota, and native session bindings when turns change.
  useEffect(() => {
    return threadProjectionStore.getState().subscribeMetadataChanges(() => {
      void queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
      void queryClient.invalidateQueries({
        queryKey: ARCHIVED_THREADS_QUERY_KEY,
      });
    });
  }, [queryClient]);
}
