/**
 * Single test-only seam resetting all singleton desktop Zustand stores, the shared
 * React Query cache, shell lifecycle coordinator, and Tauri/transport overrides between tests.
 * Imported exclusively by `apps/desktop/test/**` suites and never by production code.
 */

import { threadProjectionStore } from "@/agent/projection";
import { resetUiFailureReporting } from "@/agent/startup";
import { disposeDiffWorkerPool } from "@/components/code-view/useDiffWorkerPool";
import { clearDocumentAttachmentPreviewCache } from "@/components/document-preview/documentPreviewModel";
import { clearCodeHighlightCache } from "@/components/markdown/code/shikiHighlighter";
import { clearWorkspaceMarkdownImageCache } from "@/components/markdown/MarkdownExternalImageCard";
import { useSessionImportDialogStore } from "@/features/providers/session-import/sessionImportDialogStore";
import {
  createInitialUpdateState,
  useUpdaterStore,
} from "@/features/settings/updater/updaterStore";
import {
  bootShellLifecycle,
  useDeepLinkStore,
} from "@/features/shell/lifecycle";
import { disposeAllTerminalHosts } from "@/features/terminal/terminalHostRegistry";
import { useTerminalStore } from "@/features/terminal/terminalStore";
import { DEFAULT_TERMINAL_DRAWER_SIZE } from "@/features/terminal/terminalStoreState";
import { checkpointRestoreDialogStore } from "@/features/threads/checkpoints/checkpointRestoreDialogStore";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import { clearTurnAttachmentPreviewCache } from "@/features/threads/composer-attachments/TurnAttachmentsList";
import { useQuestionDraftStore } from "@/features/threads/interactions/questionDraftStore";
import { useProviderSwitchStore } from "@/features/threads/provider-switch";
import { useFollowupQueueStore } from "@/features/threads/submission";
import { clearEditAndResendValidation } from "@/features/threads/submission/editAndResend";
import { threadSubmitRegistry } from "@/features/threads/submission/turnSubmitGuard";
import { threadViewMemory } from "@/features/threads/threadViewMemory";
import { timelineRowHeightCache } from "@/features/threads/timeline/timelineRowHeightCache";
import { clearAllBrowserSessionState } from "@/features/workspace/browser/browserViewportSync";
import { useWorkspaceChangesPrefsStore } from "@/features/workspace/changes/changesFilter";
import { useWorkspaceFilePreviewStore } from "@/features/workspace/file-preview/filePreviewStore";
import { workspaceFileSyncStore } from "@/features/workspace/file-preview/workspaceFileSync";
import { workspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import { gitWorkflowStore } from "@/features/workspace/git-workflow/gitWorkflowStore";
import { pullRequestStore } from "@/features/workspace/pull-requests";
import { useWorkspaceCommandStore } from "@/features/workspace/workspaceCommands";
import { useWorktreeSetupConfirmStore } from "@/features/workspace/worktree-creation/worktreeSetupConfirmStore";
import { useManagedWorktreesDialogStore } from "@/features/workspace/worktree-manage/managedWorktreesDialogStore";
import { appQueryClient } from "@/lib/queryClient";
import { appShortcutRegistry } from "@/lib/shortcuts";
import {
  appToast,
  DEFAULT_SIDE_PANE_SIZE,
  INITIAL_HOST_INFO,
  unmountToastHost,
  useDialogStore,
  useDiffCommentStore,
  useDraftStore,
  useImageComposerTargetStore,
  useLayoutStore,
  useLifecycleStore,
  useNavigationStore,
  useSelectionQuoteStore,
  useSettingsStore,
  useSetupTerminalStore,
  useThreadActivityStore,
  useTraceToolbarStore,
  useWorkbenchSyncStore,
} from "@/state";
import {
  createDefaultBuiltinInstances,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";
import { resetTauriBridge } from "./fakeTauriBridge";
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
  disposeAllTerminalHosts();
  useTerminalStore.setState({
    drawerOpen: false,
    drawerSize: DEFAULT_TERMINAL_DRAWER_SIZE,
    commandTargetRoot: null,
    byRoot: {},
  });
}

// Resets the desktop updater singleton store to clean initial state between tests.
export function resetUpdaterStoreForTesting(): void {
  useUpdaterStore.setState({
    hydrated: false,
    state: createInitialUpdateState(),
    dialogOpen: false,
    actionPending: false,
    pendingInstallConfirmation: null,
  });
}

// Resets the singleton `pullRequestStore` state and bumps generation counters cleanly for tests.
export function resetPullRequestStoreForTests(): void {
  pullRequestStore.getState().syncExecutionRoot({
    workspaceId: null,
    worktreePath: null,
    rootKey: null,
    branchName: null,
    threadId: null,
    gitAvailable: false,
    hasRemotes: false,
    detachedHead: false,
  });
  pullRequestStore.setState(pullRequestStore.getInitialState(), true);
}

// Resets a Zustand store with no closure-scoped timers or subscriptions back to its initial state.
function resetStoreState<T>(store: {
  getInitialState: () => T;
  setState: (state: T, replace: true) => void;
}): void {
  store.setState(store.getInitialState(), true);
}

// Resets `useNavigationStore` and clears the active thread projection cleanly for tests.
export function resetNavigationStoreForTests(): void {
  resetStoreState(useNavigationStore);
  void threadProjectionStore.getState().activateThread(null);
}

// Clears transport/bridge overrides, React Query cache, and all 27 singleton application stores.
export function resetAppStateForTests(): void {
  stopShellLifecycleForTests();
  resetTestTransports();
  resetTauriBridge();
  appQueryClient.clear();
  resetTerminalStoreForTests();
  resetUpdaterStoreForTesting();
  resetPullRequestStoreForTests();

  useSettingsStore.setState({
    hydrated: true,
    hostInfo: INITIAL_HOST_INFO,
    settings: {
      ...DEFAULT_DESKTOP_SETTINGS,
      providerInstances: createDefaultBuiltinInstances(),
    },
  });
  resetStoreState(useNavigationStore);
  useLayoutStore.setState({
    sidebarOpen: true,
    sidebarWidth: useLayoutStore.getInitialState().sidebarWidth,
    sidePaneOpen: false,
    activeSidePaneTabId: useLayoutStore.getInitialState().activeSidePaneTabId,
    sidePaneTabOrder: [],
    fileTabs: [],
    diffTabs: [],
    recentClosedTabs: [],
    subagentTabs: [],
    sideChatTabs: [],
    browserTabs: [],
    subagentDirectoryThreadId: null,
    builtinTabOpenedAt: {},
    sidePaneSize: DEFAULT_SIDE_PANE_SIZE,
    sidePaneFullView: false,
    fullViewSurface: "side-pane",
    settingsSidebarCompactOverride: null,
    windowMaximized: false,
  });
  unmountToastHost();
  appToast.dismissAll();

  resetStoreState(useDialogStore);
  resetStoreState(useSetupTerminalStore);
  useDraftStore.getState().reset();
  useDiffCommentStore.getState().reset();
  useImageComposerTargetStore.getState().reset();
  useSelectionQuoteStore.getState().reset();
  resetStoreState(useWorkbenchSyncStore);
  useTraceToolbarStore.getState().reset();
  useDeepLinkStore.getState().reset();
  useWorktreeSetupConfirmStore.getState().reset();
  resetStoreState(useWorkspaceCommandStore);
  useFollowupQueueStore.getState().reset();
  useComposerAttachmentStore.getState().resetAll();
  useProviderSwitchStore.getState().reset();
  useSessionImportDialogStore.getState().reset();
  checkpointRestoreDialogStore.getState().reset();
  workspaceGitStore.getState().reset();
  useWorkspaceChangesPrefsStore.getState().reset();
  gitWorkflowStore.getState().reset();
  useManagedWorktreesDialogStore.getState().reset();

  threadProjectionStore.getState().reset();
  resetUiFailureReporting();
  threadViewMemory.clear();
  threadSubmitRegistry.clearAll();
  timelineRowHeightCache.clear();
  appShortcutRegistry.clear();
  clearEditAndResendValidation();
  clearTurnAttachmentPreviewCache();
  clearDocumentAttachmentPreviewCache();
  clearCodeHighlightCache();
  clearWorkspaceMarkdownImageCache();
  clearAllBrowserSessionState();
  disposeDiffWorkerPool();
  useLifecycleStore.setState(useLifecycleStore.getInitialState(), true);
  useQuestionDraftStore.setState(useQuestionDraftStore.getInitialState(), true);
  useThreadActivityStore.setState(
    useThreadActivityStore.getInitialState(),
    true,
  );
  useWorkspaceFilePreviewStore.getState().reset();
  workspaceFileSyncStore.getState().reset();
}
