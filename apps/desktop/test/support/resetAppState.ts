/**
 * Test-only seam resetting module-global application stores (`useSettingsStore`,
 * `useNavigationStore`, `appToast`, `useDialogStore`, `useDraftStore`, `useThreadNavigationStore`).
 * Imported exclusively by `*.test.ts` suites and never by production code.
 */
import {
  createDefaultBuiltinInstances,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/agent/desktopSettingsModel";
import { useExtensionUnreadStore } from "@/features/extensions";
import { useFollowupQueueStore } from "@/features/threads/submission";
import { useWorkspaceTrustStore } from "@/features/workspace/workspaceTrustStore";
import {
  appToast,
  DEFAULT_SIDE_PANE_SIZE,
  INITIAL_HOST_INFO,
  unmountToastHost,
  useDialogStore,
  useDraftStore,
  useLayoutStore,
  useLifecycleStore,
  useNavigationStore,
  useSettingsStore,
  useThreadNavigationStore,
  useWorkbenchSyncStore,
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
  unmountToastHost();
  appToast.dismissAll();
  useDialogStore.getState().reset();
  useDraftStore.getState().reset();
  useThreadNavigationStore.getState().reset();
  useWorkbenchSyncStore.getState().reset();
  useWorkspaceTrustStore.getState().reset();
  useExtensionUnreadStore.getState().reset();
  useFollowupQueueStore.getState().reset();
  useLifecycleStore.setState({
    dismissedRecoveryOrder: [],
    dismissedRecoveryTurnIds: {},
    dismissedProviderNoticeOrder: [],
    dismissedProviderNoticeKeys: {},
  });
}
