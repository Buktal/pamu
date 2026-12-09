/**
 * Test-only seam resetting module-global application stores (`useSettingsStore`,
 * `useNavigationStore`, `useNoticeStore`, `useDialogStore`, `useDraftStore`, `useThreadNavigationStore`).
 * Imported exclusively by `*.test.ts` suites and never by production code.
 */
import {
  createDefaultBuiltinInstances,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/agent/desktopSettingsModel";
import { useExtensionUnreadStore } from "@/features/extensions";
import { useFolderTrustStore } from "@/features/workspaces/folderTrustStore";
import {
  DEFAULT_SIDE_PANE_SIZE,
  INITIAL_HOST_INFO,
  useDialogStore,
  useDraftStore,
  useLayoutStore,
  useNavigationStore,
  useNoticeStore,
  useSettingsStore,
  useThreadNavigationStore,
} from "@/state";
import { resetTestTransports } from "./transportHarness";

// Clears per-test transport overrides and restores hydrated default application stores.
export function resetAppStateForTests(): void {
  resetTestTransports();
  useSettingsStore.setState({
    hydrated: true,
    hostInfo: INITIAL_HOST_INFO,
    settings: {
      ...DEFAULT_DESKTOP_SETTINGS,
      providerInstances: createDefaultBuiltinInstances(),
    },
  });
  useNavigationStore.getState().reset();
  useLayoutStore.setState({
    sidebarOpen: true,
    sidePaneOpen: false,
    sidePaneTab: "files",
    sidePaneSize: DEFAULT_SIDE_PANE_SIZE,
  });
  useNoticeStore.getState().reset();
  useDialogStore.getState().reset();
  useDraftStore.getState().reset();
  useThreadNavigationStore.getState().reset();
  useFolderTrustStore.getState().reset();
  useExtensionUnreadStore.getState().reset();
}
