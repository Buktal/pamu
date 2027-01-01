/**
 * Builds localized command palette entries, shortcut labels, and store action handlers for `ThreadSearchDialog`.
 */

import type { Workspace } from "@pamu/contracts";
import type { TFunction } from "i18next";
import { useCallback, useMemo } from "react";
import { openInExternalEditor } from "@/agent/shell";
import { useUpdaterStore } from "@/features/settings/updater/updaterStore";
import { resolveHelpMenuUpdateAction } from "@/features/shell/titlebar/TitleBarHelpMenu";
import { useTerminalStore } from "@/features/terminal/terminalStore";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { formatShortcutKeys, getShortcutSpec } from "@/lib/shortcuts";
import {
  appToast,
  type SettingsSection,
  type ShellView,
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import { buildCommandPaletteEntries } from "./commandPaletteModel";

type SearchTranslator = TFunction;

// Collects localized display labels for command palette actions and settings sections.
function buildPaletteLabels(t: SearchTranslator) {
  return {
    newThread: t("threadSearch.actionNewThread"),
    openSchedules: t("threadSearch.actionOpenSchedules"),
    toggleSidebar: t("threadSearch.actionToggleSidebar"),
    toggleSidePane: t("threadSearch.actionToggleSidePane"),
    openFilesPane: t("threadSearch.actionOpenFilesPane"),
    openChangesPane: t("threadSearch.actionOpenChangesPane"),
    toggleTerminal: t("threadSearch.actionToggleTerminal"),
    openInExternalEditor: t("threadSearch.actionOpenInExternalEditor"),
    cycleTheme: t("threadSearch.actionCycleTheme"),
    zoomIn: t("threadSearch.actionZoomIn"),
    zoomOut: t("threadSearch.actionZoomOut"),
    zoomReset: t("threadSearch.actionZoomReset"),
    openSettings: t("threadSearch.actionOpenSettings"),
    exportDiagnostics: t("threadSearch.actionExportDiagnostics"),
    checkUpdates: t("threadSearch.actionCheckUpdates"),
    openAbout: t("threadSearch.actionOpenAbout"),
    settingsSectionLabels: {
      general: t("settings.navGeneral"),
      providers: t("settings.navProviders"),
      appearance: t("settings.navAppearance"),
      shortcuts: t("settings.navShortcuts"),
      extensions: t("settings.navExtensions"),
      permissions: t("settings.navPermissions"),
      usage: t("settings.navUsage"),
      archive: t("settings.navArchive"),
      "data-storage": t("settings.navDataStorage"),
    },
  };
}

// Builds command palette action handlers that close the dialog before invoking each action.
function buildPaletteHandlers(params: {
  activeView: ShellView;
  activeWorkspace: Workspace | null;
  activeWorktreePath: string | null;
  closeAndRun: (action: () => void) => void;
}) {
  const { activeView, activeWorkspace, activeWorktreePath, closeAndRun } =
    params;
  return {
    onNewThread: () =>
      closeAndRun(() => useNavigationStore.getState().startNewThread()),
    onOpenSchedules: () =>
      closeAndRun(() => useNavigationStore.getState().openSchedules()),
    onToggleSidebar: () =>
      closeAndRun(() => {
        useLayoutStore.getState().toggleSidebarForView(activeView);
      }),
    onToggleSidePane: () =>
      closeAndRun(() => useLayoutStore.getState().toggleSidePane()),
    onOpenFilesPane: () =>
      closeAndRun(() => {
        useNavigationStore.getState().setActiveView("home");
        useLayoutStore.getState().openSidePaneTab("files");
      }),
    onOpenChangesPane: () =>
      closeAndRun(() => {
        useNavigationStore.getState().setActiveView("home");
        useLayoutStore.getState().openSidePaneTab("changes");
      }),
    onToggleTerminal: activeWorkspace
      ? () =>
          closeAndRun(() => {
            void useTerminalStore.getState().toggleDrawerForRoot({
              workspaceId: activeWorkspace.id,
              worktreePath: activeWorktreePath,
              rootKey: buildExecutionRootKey(
                activeWorkspace.id,
                activeWorktreePath,
              ),
              workspaceName: activeWorkspace.name,
            });
          })
      : undefined,
    onOpenInExternalEditor: activeWorkspace
      ? () =>
          closeAndRun(() => {
            void openInExternalEditor({
              workspaceId: activeWorkspace.id,
              worktreePath: activeWorktreePath,
            }).catch((error) => {
              appToast.errorFromUnknown(
                error,
                "errors.openExternalEditorFailed",
              );
            });
          })
      : undefined,
    onCycleTheme: () =>
      closeAndRun(() => {
        void useSettingsStore.getState().cycleTheme();
      }),
    onZoomIn: () =>
      closeAndRun(() => {
        void useSettingsStore.getState().adjustUiZoom(10);
      }),
    onZoomOut: () =>
      closeAndRun(() => {
        void useSettingsStore.getState().adjustUiZoom(-10);
      }),
    onZoomReset: () =>
      closeAndRun(() => {
        void useSettingsStore.getState().resetUiZoom();
      }),
    onOpenSettingsSection: (section: SettingsSection) =>
      closeAndRun(() => {
        const nav = useNavigationStore.getState();
        nav.setSettingsSection(section);
        nav.setActiveView("settings");
      }),
    onSelectWorkspace: (workspaceId: string) =>
      closeAndRun(() => {
        useNavigationStore.getState().startNewThread(workspaceId);
      }),
    onExportDiagnostics: () =>
      closeAndRun(() =>
        useDialogStore.getState().setDiagnosticBundleOpen(true),
      ),
    onCheckUpdates: () =>
      closeAndRun(() => {
        const updater = useUpdaterStore.getState();
        const action = resolveHelpMenuUpdateAction(updater.state.status);
        if (action === "open-update-dialog") {
          updater.setDialogOpen(true);
          return;
        }
        useDialogStore.getState().setAboutOpen(true);
        if (action === "check-and-open-about") {
          void updater.checkForUpdates();
        }
      }),
    onOpenAbout: () =>
      closeAndRun(() => useDialogStore.getState().setAboutOpen(true)),
  };
}

// Builds memoized command palette entries for the active workspace, platform shortcuts, and locale.
export function useThreadSearchPaletteEntries(params: {
  workspaces: Workspace[];
  activeWorkspace: Workspace | null;
  activeWorkspaceId: string | null;
  activeWorktreePath: string | null;
  setSearchDialogOpen: (open: boolean) => void;
  t: SearchTranslator;
}) {
  const {
    workspaces,
    activeWorkspace,
    activeWorkspaceId,
    activeWorktreePath,
    setSearchDialogOpen,
    t,
  } = params;
  const hostPlatform = useSettingsStore((state) => state.hostInfo.platform);
  const shortcutOverrides = useSettingsStore(
    (state) => state.settings.shortcutOverrides,
  );
  const activeView = useNavigationStore((state) => state.activeView);

  const formatShortcutHint = useCallback(
    (id: Parameters<typeof getShortcutSpec>[0]) =>
      formatShortcutKeys(
        getShortcutSpec(id),
        hostPlatform,
        shortcutOverrides,
      ).join(hostPlatform === "macos" ? "" : "+"),
    [hostPlatform, shortcutOverrides],
  );

  return useMemo(() => {
    const closeAndRun = (action: () => void) => {
      setSearchDialogOpen(false);
      action();
    };
    return buildCommandPaletteEntries({
      workspaces,
      activeWorkspaceId,
      shortcuts: {
        newThread: formatShortcutHint("new-thread"),
        toggleSidebar: formatShortcutHint("toggle-sidebar"),
        toggleSidePane: formatShortcutHint("toggle-side-pane"),
        toggleTerminal: formatShortcutHint("toggle-terminal"),
        openSettings: formatShortcutHint("open-settings"),
        zoomIn: formatShortcutHint("zoom-in"),
        zoomOut: formatShortcutHint("zoom-out"),
        zoomReset: formatShortcutHint("zoom-reset"),
      },
      labels: buildPaletteLabels(t),
      handlers: buildPaletteHandlers({
        activeView,
        activeWorkspace,
        activeWorktreePath,
        closeAndRun,
      }),
    });
  }, [
    activeView,
    activeWorkspace,
    activeWorkspaceId,
    activeWorktreePath,
    formatShortcutHint,
    setSearchDialogOpen,
    t,
    workspaces,
  ]);
}
