/**
 * Test-only seam resetting module-global application stores (`useSettingsStore`,
 * `useNavigationStore`, `appToast`, `useDialogStore`, `useDraftStore`, `useWorkbenchSyncStore`).
 * Imported exclusively by `*.test.ts` suites and never by production code.
 */

import { threadProjectionStore } from "@/agent/projection";
import { useExtensionUnreadStore } from "@/features/extensions";
import { bootShellLifecycle } from "@/features/shell/lifecycle";
import { useTerminalStore } from "@/features/terminal/terminalStore";
import { DEFAULT_TERMINAL_DRAWER_SIZE } from "@/features/terminal/terminalStoreState";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import { useProviderSwitchStore } from "@/features/threads/provider-switch";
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
  useWorkbenchSyncStore,
} from "@/state";
import {
  createDefaultBuiltinInstances,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/desktopSettingsModel";
import { resetTestTransports } from "./transportHarness";

let stopTestShellLifecycle: (() => void) | null = null;

// Boots the shell lifecycle coordinator once for integration tests and tracks its cleanup disposer.
export function startShellLifecycleForTests(): () => void {
  stopTestShellLifecycle?.();
  const stop = bootShellLifecycle();
  stopTestShellLifecycle = stop;
  return () => {
    stop();
    if (stopTestShellLifecycle === stop) {
      stopTestShellLifecycle = null;
    }
  };
}

// Disposes any shell lifecycle coordinator active in the current test case.
export function stopShellLifecycleForTests(): void {
  stopTestShellLifecycle?.();
  stopTestShellLifecycle = null;
}

// Restores the singleton integrated terminal store to its clean default in-memory state for tests.
export function resetTerminalStoreForTests(): void {
  useTerminalStore.setState({
    drawerOpen: false,
    drawerSize: DEFAULT_TERMINAL_DRAWER_SIZE,
    commandTargetRoot: null,
    byRoot: {},
  });
}

// Clears per-test transport overrides and restores hydrated default application stores.
export function resetAppStateForTests(): void {
  stopShellLifecycleForTests();
  resetTestTransports();
  resetTerminalStoreForTests();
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
  useWorkbenchSyncStore.getState().reset();
  useWorkspaceTrustStore.getState().reset();
  useExtensionUnreadStore.getState().reset();
  useFollowupQueueStore.getState().reset();
  useComposerAttachmentStore.getState().resetAll();
  useProviderSwitchStore.getState().reset();
  threadProjectionStore.setState({ activeThreadId: null, projections: {} });
  useLifecycleStore.setState({
    dismissedRecoveryOrder: [],
    dismissedRecoveryTurnIds: {},
    dismissedProviderNoticeOrder: [],
    dismissedProviderNoticeKeys: {},
  });
}
