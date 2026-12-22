/**
 * Builds localized command palette entries, shortcut labels, and store action handlers for `ThreadSearchDialog`.
 */

import type { Workspace } from "@pamu/contracts";
import { useCallback, useMemo } from "react";
import type { useTranslation } from "react-i18next";
import { openInExternalEditor } from "@/agent/shell";
import { useTerminalStore } from "@/features/terminal/terminalStore";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { formatShortcutKeys, getShortcutSpec } from "@/lib/shortcuts";
import {
  appToast,
  type SettingsSection,
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import {
  buildCommandPaletteEntries,
  selectCommandPaletteWorkspace,
} from "./commandPaletteModel";

type SearchTranslator = ReturnType<typeof useTranslation>["t"];

// Collects localized display labels for command palette actions and settings sections.
function buildPaletteLabels(t: SearchTranslator) {
  return {
    newTask: t("threadSearch.actionNewTask"),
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
    openAbout: t("threadSearch.actionOpenAbout"),
    settingsSectionLabels: {
      general: t("settings.navGeneral"),
      providers: t("settings.navProviders"),
      appearance: t("settings.navAppearance"),
      shortcuts: t("settings.navShortcuts"),
      "extensions-mcp": t("extensions.navExternalMcp"),
      "extensions-rules-skills": t("extensions.navRulesAndSkills"),
      usage: t("settings.navUsage"),
      archive: t("settings.navArchive"),
      "data-storage": t("settings.navDataStorage"),
      about: t("settings.navAbout"),
    },
  };
}

// Builds command palette action handlers that close the dialog before invoking each action.
function buildPaletteHandlers(params: {
  activeWorkspace: Workspace | null;
  activeWorktreePath: string | null;
  closeAndRun: (action: () => void) => void;
}) {
  const { activeWorkspace, activeWorktreePath, closeAndRun } = params;
  return {
    onNewTask: () =>
      closeAndRun(() => useNavigationStore.getState().startNewTask()),
    onToggleSidebar: () =>
      closeAndRun(() => useLayoutStore.getState().toggleSidebar()),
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
    onToggleTerminal: () =>
      closeAndRun(() => {
        if (!activeWorkspace) return;
        void useTerminalStore.getState().toggleDrawerForRoot({
          workspaceId: activeWorkspace.id,
          worktreePath: activeWorktreePath,
          rootKey: buildExecutionRootKey(
            activeWorkspace.id,
            activeWorktreePath,
          ),
          workspaceName: activeWorkspace.name,
        });
      }),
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
        selectCommandPaletteWorkspace(workspaceId);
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

  const formatShortcutHint = useCallback(
    (id: Parameters<typeof getShortcutSpec>[0]) =>
      formatShortcutKeys(getShortcutSpec(id), hostPlatform).join(
        hostPlatform === "macos" ? "" : "+",
      ),
    [hostPlatform],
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
        newTask: formatShortcutHint("new-task"),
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
        activeWorkspace,
        activeWorktreePath,
        closeAndRun,
      }),
    });
  }, [
    activeWorkspace,
    activeWorkspaceId,
    activeWorktreePath,
    formatShortcutHint,
    setSearchDialogOpen,
    t,
    workspaces,
  ]);
}
