/**
 * Unit tests for `shellRuntime` (global shell shortcut registration, store-driven modal predicates,
 * native menu action routing) and `useLifecycleStore.subscribe()` disposal safety.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  ExitPromptDismissedPayload,
  ExitPromptPayload,
  ProviderAuthChangedEvent,
  RuntimeExitSummary,
  StreamMessage,
  Thread,
  ThreadsAutoArchivedEvent,
  Workspace,
  WorkspaceLaunchRequestedEvent,
} from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import {
  resetAppStateForTests,
  resetPullRequestStoreForTests,
  resetTerminalStoreForTests,
  resetUpdaterStoreForTesting,
  startShellLifecycleForTests,
  stopShellLifecycleForTests,
} from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import {
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { threadProjectionStore } from "@/agent/projection";
import { useUpdaterStore } from "@/features/settings/updater/updaterStore";
import {
  registerGlobalShellShortcuts,
  subscribeCliWorkspaceLaunches,
  subscribeHostMenuActions,
  subscribeProviderAuthInvalidation,
  subscribeSettingsLanguageSync,
  subscribeThreadMetadataInvalidation,
  subscribeThreadsAutoArchivedInvalidation,
} from "@/features/shell/lifecycle/shellRuntime";
import { useTerminalStore } from "@/features/terminal/terminalStore";
import type { ComposerAttachmentItem } from "@/features/threads/composer-attachments/attachmentModel";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import { useQuestionDraftStore } from "@/features/threads/interactions/questionDraftStore";
import { useProviderSwitchStore } from "@/features/threads/provider-switch";
import {
  followupEditAttachmentScope,
  useFollowupQueueStore,
} from "@/features/threads/submission";
import {
  archiveWorkspaceThread,
  deleteWorkspaceThread,
} from "@/features/workspace";
import { gitWorkflowStore } from "@/features/workspace/git-workflow/gitWorkflowStore";
import { pullRequestStore } from "@/features/workspace/pull-requests";
import i18n from "@/i18n";
import { createExecutionRootTarget } from "@/lib/executionRoot";
import { appQueryClient } from "@/lib/queryClient";
import { createShortcutRegistry } from "@/lib/shortcuts";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  isBlockingModalOpen,
  providerProbeQueryKey,
  THREADS_QUERY_KEY,
  useDialogStore,
  useDraftStore,
  useLayoutStore,
  useLifecycleStore,
  useNavigationStore,
  useSettingsStore,
  useThreadActivityStore,
  useWorkbenchSyncStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";
import { activateModalScope } from "@/state/dialogStore";

// Builds a minimal KeyboardEvent-like object tracking `preventDefault()` calls.
function keyEvent(
  overrides: Partial<KeyboardEvent>,
): KeyboardEvent & { prevented: boolean } {
  const event = {
    key: "",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    prevented: false,
    preventDefault() {
      event.prevented = true;
    },
    ...overrides,
  };
  return event as unknown as KeyboardEvent & { prevented: boolean };
}

afterEach(() => {
  stopShellLifecycleForTests();
  resetTestTransports();
  resetUpdaterStoreForTesting();
  useDialogStore.setState(useDialogStore.getInitialState(), true);
  useDraftStore.getState().reset();
  useWorkbenchSyncStore.setState(useWorkbenchSyncStore.getInitialState(), true);
  useThreadActivityStore.setState(
    useThreadActivityStore.getInitialState(),
    true,
  );
  useComposerAttachmentStore.getState().resetAll();
  useFollowupQueueStore.getState().reset();
  useProviderSwitchStore.getState().reset();
  threadProjectionStore.setState({ projections: {} });
  resetTerminalStoreForTests();
  gitWorkflowStore.setState({
    createBranchOpen: false,
    commitDialogOpen: false,
    pushDialogOpen: false,
    switchAssistStep: null,
  });
  resetPullRequestStoreForTests();
  useLifecycleStore.setState({
    exitPrompt: null,
    exitSettling: false,
  });
  useNavigationStore.setState({
    activeView: "home",
    activeWorkspaceId: null,
    activeThreadId: null,
  });
  useLayoutStore.setState({
    sidebarOpen: true,
    sidePaneOpen: false,
  });
});

describe("registerGlobalShellShortcuts", () => {
  test("dispatches global shell shortcuts, gates close-view on Settings & modal state, and respects canShowTerminal", async () => {
    const registry = createShortcutRegistry();
    let canShowTerminal = false;
    let exitCalls = 0;
    const dispose = registerGlobalShellShortcuts({
      registry,
      canShowTerminal: () => canShowTerminal,
      getActiveExecutionRoot: () => null,
      onRequestExit: async () => {
        exitCalls += 1;
      },
    });

    try {
      // Mod+K toggles search dialog.
      expect(
        registry.dispatch(keyEvent({ key: "k", ctrlKey: true }), {
          platform: "windows",
          modalOpen: false,
        }),
      ).toBe("search-threads");
      expect(useDialogStore.getState().commandPaletteOpen).toBe(true);

      // Mod+B toggles sidebar; Mod+Shift+E toggles side pane.
      registry.dispatch(keyEvent({ key: "b", ctrlKey: true }), {
        platform: "windows",
        modalOpen: false,
      });
      expect(useLayoutStore.getState().sidebarOpen).toBe(false);
      registry.dispatch(keyEvent({ key: "e", ctrlKey: true, shiftKey: true }), {
        platform: "windows",
        modalOpen: false,
      });
      expect(useLayoutStore.getState().sidePaneOpen).toBe(true);

      // Mod+J yields false when terminal cannot be shown (e.g., Settings/Onboarding).
      const blockedTerminalEvent = keyEvent({ key: "j", ctrlKey: true });
      expect(
        registry.dispatch(blockedTerminalEvent, {
          platform: "windows",
          modalOpen: false,
        }),
      ).toBeNull();
      expect(blockedTerminalEvent.prevented).toBe(false);

      // Mod+, opens Settings; Esc closes Settings only when no modal is open.
      registry.dispatch(keyEvent({ key: ",", ctrlKey: true }), {
        platform: "windows",
        modalOpen: false,
      });
      expect(useNavigationStore.getState().activeView).toBe("settings");

      const blockedEsc = keyEvent({ key: "Escape" });
      expect(
        registry.dispatch(blockedEsc, {
          platform: "windows",
          modalOpen: true,
        }),
      ).toBeNull();
      expect(useNavigationStore.getState().activeView).toBe("settings");

      const clearEsc = keyEvent({ key: "Escape" });
      expect(
        registry.dispatch(clearEsc, {
          platform: "windows",
          modalOpen: false,
        }),
      ).toBe("close-view");
      expect(useNavigationStore.getState().activeView).toBe("home");

      // Esc on home view returns false so no global handler swallows it.
      const homeEsc = keyEvent({ key: "Escape" });
      expect(
        registry.dispatch(homeEsc, {
          platform: "windows",
          modalOpen: false,
        }),
      ).toBeNull();
      expect(homeEsc.prevented).toBe(false);

      // Mod+Q flushes drafts and triggers host exit request on Linux/macOS (Windows uses Alt+F4).
      registry.dispatch(keyEvent({ key: "q", ctrlKey: true }), {
        platform: "linux",
        modalOpen: false,
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(exitCalls).toBe(1);

      // Mod+J executes when terminal is permitted.
      canShowTerminal = true;
      expect(
        registry.dispatch(keyEvent({ key: "j", ctrlKey: true }), {
          platform: "windows",
          modalOpen: false,
        }),
      ).toBe("toggle-terminal");
    } finally {
      dispose();
    }
  });

  test("dispatches adjacent thread switching and history navigation shortcuts cleanly", () => {
    const activateSpy = spyOn(
      threadProjectionStore.getState(),
      "activateThread",
    ).mockImplementation(async () => {});
    const registry = createShortcutRegistry();
    let cachedThreads: Thread[] = [
      { ...makeCleanupThread("t-1"), workspaceId: "ws-1" },
      { ...makeCleanupThread("t-2"), workspaceId: "ws-2" },
      {
        ...makeCleanupThread("t-archived"),
        workspaceId: "ws-3",
        archivedAt: 5,
      },
      { ...makeCleanupThread("t-3"), workspaceId: "ws-3" },
    ];
    const dispose = registerGlobalShellShortcuts({
      registry,
      canShowTerminal: () => false,
      getActiveExecutionRoot: () => null,
      getCachedThreads: () => cachedThreads,
    });

    try {
      useNavigationStore.setState(useNavigationStore.getInitialState(), true);

      // Next thread from no active thread selects the first active thread.
      expect(
        registry.dispatch(
          keyEvent({ key: "ArrowDown", metaKey: true, altKey: true }),
          { platform: "macos", modalOpen: false },
        ),
      ).toBe("next-thread");
      expect(useNavigationStore.getState().activeThreadId).toBe("t-1");

      // Next thread steps to t-2, then skips archived thread to t-3, then wraps to t-1.
      registry.dispatch(
        keyEvent({ key: "ArrowDown", metaKey: true, altKey: true }),
        { platform: "macos", modalOpen: false },
      );
      expect(useNavigationStore.getState().activeThreadId).toBe("t-2");

      registry.dispatch(
        keyEvent({ key: "ArrowDown", metaKey: true, altKey: true }),
        { platform: "macos", modalOpen: false },
      );
      expect(useNavigationStore.getState().activeThreadId).toBe("t-3");

      // Previous thread wraps back to t-2.
      expect(
        registry.dispatch(
          keyEvent({ key: "ArrowUp", ctrlKey: true, altKey: true }),
          { platform: "windows", modalOpen: false },
        ),
      ).toBe("previous-thread");
      expect(useNavigationStore.getState().activeThreadId).toBe("t-2");

      // Mod+[ steps back through visited history (t-3), Mod+] steps forward (t-2).
      expect(
        registry.dispatch(keyEvent({ key: "[", metaKey: true }), {
          platform: "macos",
          modalOpen: false,
        }),
      ).toBe("navigate-thread-back");
      expect(useNavigationStore.getState().activeThreadId).toBe("t-3");

      expect(
        registry.dispatch(keyEvent({ key: "]", ctrlKey: true }), {
          platform: "linux",
          modalOpen: false,
        }),
      ).toBe("navigate-thread-forward");
      expect(useNavigationStore.getState().activeThreadId).toBe("t-2");

      // Thread switching and history shortcuts no-op when viewing Settings or Schedules.
      useNavigationStore.getState().setActiveView("settings");
      const settingsNextEvent = keyEvent({
        key: "ArrowDown",
        metaKey: true,
        altKey: true,
      });
      expect(
        registry.dispatch(settingsNextEvent, {
          platform: "macos",
          modalOpen: false,
        }),
      ).toBeNull();
      expect(useNavigationStore.getState().activeView).toBe("settings");
      expect(useNavigationStore.getState().activeThreadId).toBe("t-2");

      useNavigationStore.getState().setActiveView("home");

      // With fewer than 2 active threads, adjacent switching is a clean no-op.
      cachedThreads = [{ ...makeCleanupThread("t-2"), workspaceId: "ws-2" }];
      const singleThreadEvent = keyEvent({
        key: "ArrowDown",
        metaKey: true,
        altKey: true,
      });
      expect(
        registry.dispatch(singleThreadEvent, {
          platform: "macos",
          modalOpen: false,
        }),
      ).toBeNull();
      expect(singleThreadEvent.prevented).toBe(false);
    } finally {
      dispose();
      activateSpy.mockRestore();
    }
  });

  test("adjacent thread switching follows sidebar workspace grouping and pinned-first visual order", () => {
    const activateSpy = spyOn(
      threadProjectionStore.getState(),
      "activateThread",
    ).mockImplementation(async () => {});
    const registry = createShortcutRegistry();
    const cachedWorkspaces = [
      {
        id: "ws-a",
        name: "Alpha",
        path: "/tmp/a",
        available: true,
        isGitRepo: true,
        gitBranch: "main",
        lastOpenedAt: 200,
        defaultInstanceId: null,
        defaultModelId: null,
        defaultPermissionMode: null,
        autoRunWorktreeSetup: false,
      },
      {
        id: "ws-b",
        name: "Beta",
        path: "/tmp/b",
        available: true,
        isGitRepo: true,
        gitBranch: "main",
        lastOpenedAt: 100,
        defaultInstanceId: null,
        defaultModelId: null,
        defaultPermissionMode: null,
        autoRunWorktreeSetup: false,
      },
    ];
    // Raw list sorted by updatedAt DESC puts ws-b first, while sidebar groups ws-a (pinned first) before ws-b.
    const cachedThreads: Thread[] = [
      { ...makeCleanupThread("t-b1"), workspaceId: "ws-b", updatedAt: 300 },
      {
        ...makeCleanupThread("t-a-unpinned"),
        workspaceId: "ws-a",
        updatedAt: 200,
      },
      {
        ...makeCleanupThread("t-a-pinned"),
        workspaceId: "ws-a",
        pinnedAt: 10,
        updatedAt: 100,
      },
    ];
    const dispose = registerGlobalShellShortcuts({
      registry,
      canShowTerminal: () => false,
      getActiveExecutionRoot: () => null,
      getCachedThreads: () => cachedThreads,
      getCachedWorkspaces: () => cachedWorkspaces,
    });

    try {
      useNavigationStore.setState(useNavigationStore.getInitialState(), true);
      registry.dispatch(
        keyEvent({ key: "ArrowDown", metaKey: true, altKey: true }),
        { platform: "macos", modalOpen: false },
      );
      expect(useNavigationStore.getState().activeThreadId).toBe("t-a-pinned");

      registry.dispatch(
        keyEvent({ key: "ArrowDown", metaKey: true, altKey: true }),
        { platform: "macos", modalOpen: false },
      );
      expect(useNavigationStore.getState().activeThreadId).toBe("t-a-unpinned");

      registry.dispatch(
        keyEvent({ key: "ArrowDown", metaKey: true, altKey: true }),
        { platform: "macos", modalOpen: false },
      );
      expect(useNavigationStore.getState().activeThreadId).toBe("t-b1");
    } finally {
      dispose();
      activateSpy.mockRestore();
    }
  });

  test("Mod+Shift+T consecutively restores recently closed right-pane tabs in LIFO order and gates on view/empty stack", () => {
    const registry = createShortcutRegistry();
    const dispose = registerGlobalShellShortcuts({
      registry,
      canShowTerminal: () => false,
      getActiveExecutionRoot: () => null,
    });

    try {
      useNavigationStore.setState(useNavigationStore.getInitialState(), true);
      useLayoutStore.setState(useLayoutStore.getInitialState(), true);

      // Empty recent-closed stack declines the shortcut cleanly without opening the side pane.
      const emptyEvent = keyEvent({ key: "t", ctrlKey: true, shiftKey: true });
      expect(
        registry.dispatch(emptyEvent, {
          platform: "windows",
          modalOpen: false,
        }),
      ).toBeNull();
      expect(emptyEvent.prevented).toBe(false);
      expect(useLayoutStore.getState().sidePaneOpen).toBe(false);

      // Open and close a file tab, a diff tab, and a browser preview tab (LIFO close order: file -> diff -> browser).
      const layout = useLayoutStore.getState();
      const fileTabId = layout.openFileTab({
        rootKey: "ws-1:main",
        workspaceId: "ws-1",
        worktreePath: null,
        relativePath: "src/app.ts",
      });
      const diffTabId = layout.openDiffTab({
        threadId: "thread-1",
        turnId: "turn-1",
        file: {
          path: "src/diff.ts",
          oldPath: null,
          kind: "modified",
          isBinary: false,
          additions: 3,
          deletions: 1,
          beforeBlob: null,
          afterBlob: null,
        },
      });
      const browserTabId = layout.openBrowserTab({
        url: "http://localhost:5173",
        title: "Preview",
      });
      if (!fileTabId) {
        throw new Error("expected fileTabId");
      }
      useLayoutStore.getState().closeSidePaneTab(fileTabId);
      useLayoutStore.getState().closeSidePaneTab(diffTabId);
      useLayoutStore.getState().closeSidePaneTab(browserTabId);
      useLayoutStore.getState().setSidePaneOpen(false);
      expect(useLayoutStore.getState().recentClosedTabs).toHaveLength(3);

      // Settings view declines Mod+Shift+T without popping the stack.
      useNavigationStore.getState().setActiveView("settings");
      expect(
        registry.dispatch(
          keyEvent({ key: "T", metaKey: true, shiftKey: true }),
          { platform: "macos", modalOpen: false },
        ),
      ).toBeNull();
      expect(useLayoutStore.getState().recentClosedTabs).toHaveLength(3);

      // Returning to workspace view reopens browser -> diff -> file consecutively and opens the side pane.
      useNavigationStore.getState().setActiveView("home");
      expect(
        registry.dispatch(
          keyEvent({ key: "T", metaKey: true, shiftKey: true }),
          { platform: "macos", modalOpen: false },
        ),
      ).toBe("reopen-closed-side-pane-tab");
      expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
      expect(useLayoutStore.getState().browserTabs).toHaveLength(1);
      expect(useLayoutStore.getState().recentClosedTabs).toHaveLength(2);

      expect(
        registry.dispatch(
          keyEvent({ key: "t", ctrlKey: true, shiftKey: true }),
          { platform: "windows", modalOpen: false },
        ),
      ).toBe("reopen-closed-side-pane-tab");
      expect(useLayoutStore.getState().diffTabs).toHaveLength(1);
      expect(useLayoutStore.getState().activeSidePaneTabId).toBe(diffTabId);
      expect(useLayoutStore.getState().recentClosedTabs).toHaveLength(1);

      expect(
        registry.dispatch(
          keyEvent({ key: "t", ctrlKey: true, shiftKey: true }),
          { platform: "linux", modalOpen: false },
        ),
      ).toBe("reopen-closed-side-pane-tab");
      expect(useLayoutStore.getState().fileTabs).toHaveLength(1);
      expect(useLayoutStore.getState().activeSidePaneTabId).toBe(fileTabId);
      expect(useLayoutStore.getState().recentClosedTabs).toHaveLength(0);

      // Once exhausted, the next Mod+Shift+T declines cleanly.
      expect(
        registry.dispatch(
          keyEvent({ key: "t", ctrlKey: true, shiftKey: true }),
          { platform: "windows", modalOpen: false },
        ),
      ).toBeNull();
    } finally {
      dispose();
    }
  });
});

describe("ShellLifecycleCoordinator, modal scope ownership, & subscribeHostMenuActions", () => {
  test("feature stores do not duplicate modal scopes at import time; OverlayModalScope owns modal blocking", () => {
    expect(isBlockingModalOpen()).toBe(false);
    expect(useDialogStore.getState().activeModalScopes.size).toBe(0);

    // Toggling headless feature dialog flags must not register duplicate store-layer modal scopes.
    useUpdaterStore.setState({ dialogOpen: true });
    gitWorkflowStore.setState({ commitDialogOpen: true, pushDialogOpen: true });
    pullRequestStore.setState({ dialogOpen: true });
    useLifecycleStore.getState().openExitPrompt({
      promptId: 1,
      summary: {
        shuttingDown: false,
        activeTurns: [],
        pendingInteractions: [],
        activeGitDeliveries: [],
        activeCompactions: [],
        activeWorktreeCreations: [],
        activeCheckpointRestores: [],
      },
    });
    expect(useDialogStore.getState().activeModalScopes.size).toBe(0);
    expect(isBlockingModalOpen()).toBe(false);

    // Single OverlayModalScope registration controls blocking state cleanly (including nested dialogs).
    expect(useDialogStore.getState().activeModalScopes.size).toBe(0);
    const closeOuter = activateModalScope("overlay-dialog:checkpoint-restore");
    expect(useDialogStore.getState().activeModalScopes.size).toBe(1);
    expect(isBlockingModalOpen()).toBe(true);
    const closeInner = activateModalScope("overlay-dialog:managed-worktrees");
    expect(useDialogStore.getState().activeModalScopes.size).toBe(2);
    closeInner();
    expect(useDialogStore.getState().activeModalScopes.size).toBe(1);
    closeOuter();
    expect(useDialogStore.getState().activeModalScopes.size).toBe(0);
    expect(isBlockingModalOpen()).toBe(false);

    // Neither CheckpointRestoreDialog nor ManagedWorktreesDialog registers a duplicate direct modal scope.
    const checkpointSrc = readFileSync(
      resolve(
        import.meta.dir,
        "../../../../ui/features/threads/checkpoints/CheckpointRestoreDialog.tsx",
      ),
      "utf8",
    );
    const worktreesSrc = readFileSync(
      resolve(
        import.meta.dir,
        "../../../../ui/features/workspace/worktree-manage/ManagedWorktreesDialog.tsx",
      ),
      "utf8",
    );
    for (const src of [checkpointSrc, worktreesSrc]) {
      expect(src).toContain("<AppDialogContent");
      expect(src).not.toContain("useModalScope");
      expect(src).not.toContain("enterModalScope");
    }
  });

  test("resetAppStateForTests clears projectionOrder", () => {
    threadProjectionStore.setState({
      projectionOrder: ["thread-1"],
    });
    resetAppStateForTests();
    const state = threadProjectionStore.getState();
    expect(state.projectionOrder).toEqual([]);
  });

  test("bootShellLifecycle wires cross-store bridges cleanly and stops all reactions after dispose", () => {
    // 1. Before bootShellLifecycle(), store mutations cause zero cross-store side effects.
    useUpdaterStore.setState((prev) => ({
      state: {
        ...prev.state,
        currentVersion: "1.2.3",
        packagingKind: "nsis",
      },
    }));
    expect(useWorkbenchSyncStore.getState().hostUpdateMetadata).toEqual({
      currentVersion: null,
      packagingKind: null,
    });

    useQuestionDraftStore.getState().setQuestionDraft("t-pre", "req-pre", {
      q1: { mode: "choices", optionIds: ["a"], text: "" },
    });
    useDraftStore.getState().clearThreadEphemeralState("t-pre");
    expect(useQuestionDraftStore.getState().drafts["req-pre"]).toBeDefined();

    // 2. Booting the coordinator syncs initial updater metadata and wires all cross-store bridges.
    const dispose = startShellLifecycleForTests();
    expect(useWorkbenchSyncStore.getState().hostUpdateMetadata).toEqual({
      currentVersion: "1.2.3",
      packagingKind: "nsis",
    });

    // Draft clear fans out to thread UI state, composer attachments, and thread activity.
    useThreadActivityStore.setState({
      unreadOutcomeByThreadId: { "t-boot": "completed" },
      unreadOrder: ["t-boot"],
    });
    useDraftStore.getState().clearThreadEphemeralState("t-pre");
    expect(useQuestionDraftStore.getState().drafts["req-pre"]).toBeUndefined();
    useDraftStore.getState().clearThreadEphemeralState("t-boot");
    expect(
      useThreadActivityStore.getState().unreadOutcomeByThreadId["t-boot"],
    ).toBeUndefined();

    // Execution-root removal signal prunes terminal slices cleanly.
    const root = createExecutionRootTarget({
      workspaceId: "ws-life",
      workspacePath: "/repos/life",
    });
    useTerminalStore.setState({
      byRoot: {
        [root.rootKey]: {
          tabs: [],
          activeTerminalId: null,
          creating: false,
          notice: null,
          creationError: null,
        },
      },
    });
    useWorkbenchSyncStore
      .getState()
      .notifyExecutionRootRemoved({ workspaceId: "ws-life" });
    expect(useTerminalStore.getState().byRoot[root.rootKey]).toBeUndefined();

    // 3. After dispose(), subsequent mutations no longer trigger cross-store reactions.
    dispose();
    useUpdaterStore.setState((prev) => ({
      state: {
        ...prev.state,
        currentVersion: "9.9.9",
        packagingKind: "dmg",
      },
    }));
    expect(useWorkbenchSyncStore.getState().hostUpdateMetadata).toEqual({
      currentVersion: "1.2.3",
      packagingKind: "nsis",
    });
  });

  test("routes native menu actions to navigation, dialog, and layout stores and stops after dispose", async () => {
    const menuChannel = createEventChannel<
      "open-settings" | "open-about" | "toggle-sidebar"
    >();
    installTestTransports({
      shell: {
        subscribeMenuActions: menuChannel.subscribe,
      },
    });

    const dispose = subscribeHostMenuActions();
    await Promise.resolve();

    menuChannel.emit("open-settings");
    expect(useNavigationStore.getState().activeView).toBe("settings");

    menuChannel.emit("open-about");
    expect(useDialogStore.getState().aboutOpen).toBe(true);

    // Blocking modal scopes (including open About dialog) suppress native menu actions.
    menuChannel.emit("toggle-sidebar");
    expect(useLayoutStore.getState().settingsSidebarCompactOverride).toBeNull();
    expect(useLayoutStore.getState().sidebarOpen).toBe(true);
    useDialogStore.setState({ aboutOpen: false });

    // In Settings mode, toggle-sidebar toggles the compact icon rail override instead of hiding the rail.
    menuChannel.emit("toggle-sidebar");
    expect(useLayoutStore.getState().settingsSidebarCompactOverride).toBe(true);
    expect(useLayoutStore.getState().sidebarOpen).toBe(true);

    // Returning to Home restores standard workspace sidebar open/collapse toggling.
    useNavigationStore.setState({ activeView: "home" });
    menuChannel.emit("toggle-sidebar");
    expect(useLayoutStore.getState().sidebarOpen).toBe(false);

    const releaseModal = activateModalScope("overlay-dialog:menu-guard");
    menuChannel.emit("toggle-sidebar");
    expect(useLayoutStore.getState().sidebarOpen).toBe(false);
    menuChannel.emit("open-settings");
    expect(useNavigationStore.getState().activeView).toBe("home");
    useDialogStore.setState({ aboutOpen: false });
    menuChannel.emit("open-about");
    expect(useDialogStore.getState().aboutOpen).toBe(false);
    releaseModal();

    dispose();
    menuChannel.emit("toggle-sidebar");
    expect(useLayoutStore.getState().sidebarOpen).toBe(false);
  });
});

describe("useLifecycleStore.subscribe disposal safety", () => {
  const emptySummary: RuntimeExitSummary = {
    shuttingDown: false,
    activeTurns: [],
    pendingInteractions: [],
    activeGitDeliveries: [],
    activeCompactions: [],
    activeWorktreeCreations: [],
    activeCheckpointRestores: [],
  };

  test("subscribes to exit prompt, dismissal & settling events, guards monotonic promptId races, and ignores events after disposal", async () => {
    const promptChannel = createEventChannel<ExitPromptPayload>();
    const dismissedChannel = createEventChannel<ExitPromptDismissedPayload>();
    const settlingChannel = createEventChannel<void>();
    const ackedIds: number[] = [];
    const confirmedIds: number[] = [];
    installTestTransports({
      shell: {
        subscribeExitPrompt: promptChannel.subscribe,
        subscribeExitPromptDismissed: dismissedChannel.subscribe,
        subscribeExitSettling: settlingChannel.subscribe,
        ackExitPrompt: async (promptId) => {
          ackedIds.push(promptId);
        },
        confirmAppExit: async (promptId) => {
          confirmedIds.push(promptId);
        },
        ackDraftsFlushed: async () => {},
      },
    });

    const dispose = await useLifecycleStore.getState().subscribe();
    promptChannel.emit({ promptId: 1, summary: emptySummary });
    expect(useLifecycleStore.getState().exitPrompt).not.toBeNull();
    expect(useLifecycleStore.getState().exitPromptId).toBe(1);
    expect(ackedIds).toEqual([1]);

    // Dismissing prompt #1 closes the modal and ignores late re-delivery of prompt #1.
    dismissedChannel.emit({ promptId: 1 });
    expect(useLifecycleStore.getState().exitPrompt).toBeNull();
    expect(useLifecycleStore.getState().exitPromptId).toBeNull();
    promptChannel.emit({ promptId: 1, summary: emptySummary });
    expect(useLifecycleStore.getState().exitPrompt).toBeNull();

    // Newer monotonic prompt #2 opens and confirms with promptId 2.
    promptChannel.emit({ promptId: 2, summary: emptySummary });
    expect(useLifecycleStore.getState().exitPromptId).toBe(2);
    expect(ackedIds).toEqual([1, 2]);
    await useLifecycleStore.getState().confirmExit();
    expect(confirmedIds).toEqual([2]);

    settlingChannel.emit(undefined);
    expect(useLifecycleStore.getState().exitSettling).toBe(true);

    dispose();
    useLifecycleStore.setState({
      exitPrompt: null,
      exitPromptId: null,
      exitSettling: false,
    });
    promptChannel.emit({ promptId: 3, summary: emptySummary });
    settlingChannel.emit(undefined);
    expect(useLifecycleStore.getState().exitPrompt).toBeNull();
    expect(useLifecycleStore.getState().exitSettling).toBe(false);
  });

  test("rolls back fulfilled exit-prompt listener and disables active guard when subscribeExitSettling rejects", async () => {
    const promptChannel = createEventChannel<ExitPromptPayload>();
    const dismissedChannel = createEventChannel<ExitPromptDismissedPayload>();
    let promptUnlistenCalls = 0;
    installTestTransports({
      shell: {
        subscribeExitPrompt: async (listener) => {
          const unlisten = await promptChannel.subscribe(listener);
          return () => {
            promptUnlistenCalls += 1;
            unlisten();
          };
        },
        subscribeExitPromptDismissed: dismissedChannel.subscribe,
        subscribeExitSettling: async () => {
          throw new Error("exit settling channel unavailable");
        },
      },
    });

    await expect(useLifecycleStore.getState().subscribe()).rejects.toThrow(
      "exit settling channel unavailable",
    );
    expect(promptUnlistenCalls).toBe(1);

    // Even if a late event fires after rollback, the deactivated listener ignores it.
    promptChannel.emit({ promptId: 1, summary: emptySummary });
    expect(useLifecycleStore.getState().exitPrompt).toBeNull();
  });
});

describe("subscribeSettingsLanguageSync", () => {
  test("syncs i18next locale from useSettingsStore.settings.language and stops after dispose", async () => {
    const previousSettings = useSettingsStore.getState().settings;
    const dispose = subscribeSettingsLanguageSync();
    try {
      useSettingsStore.setState({
        settings: { ...previousSettings, language: "en-us" },
      });
      await Promise.resolve();
      expect(i18n.language).toBe("en-US");

      useSettingsStore.setState({
        settings: { ...previousSettings, language: "zh-cn" },
      });
      await Promise.resolve();
      expect(i18n.language).toBe("zh-CN");

      dispose();
      useSettingsStore.setState({
        settings: { ...previousSettings, language: "en-us" },
      });
      await Promise.resolve();
      expect(i18n.language).toBe("zh-CN");
    } finally {
      dispose();
      useSettingsStore.setState({ settings: previousSettings });
      await i18n.changeLanguage("zh-CN");
    }
  });
});

// Builds a minimal staged attachment fixture for thread cleanup leak tests.
function makeReadyAttachment(
  id: string,
  stagedId: string,
): ComposerAttachmentItem {
  return {
    id,
    stagedId,
    fileName: `${stagedId}.txt`,
    mimeType: "text/plain",
    sizeBytes: 64,
    source: "picker",
    status: "ready",
    error: null,
    thumbnailDataUrl: null,
    retryInput: {
      kind: "localFile",
      path: `/tmp/${stagedId}.txt`,
      source: "picker",
    },
    order: 1,
  };
}

// Builds a minimal Thread fixture for delete/archive cleanup tests.
function makeCleanupThread(id: string): Thread {
  return {
    id,
    workspaceId: "ws-clean",
    workspace: "/repos/clean",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "claude",
      executablePath: null,
      serverUrl: null,
    },
    instanceId: "claude",
    instanceDisplayName: "Claude",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Cleanup target",
    isTitleLocked: false,
    nativeSessionId: null,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    importSourceProviderId: null,
    isImportHistoryTruncated: false,
    importedAt: null,
    contextUsage: null,
    isContextUsagePending: false,
    permissionMode: "read_only",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe("ShellLifecycleCoordinator thread delete/archive cleanup", () => {
  test("purges follow-up queue, follow-up edit attachments, provider switch draft, and cancels all staged files on delete and archive", async () => {
    for (const mode of ["delete", "archive"] as const) {
      const threadId = `thread-${mode}-leak`;
      const thread = makeCleanupThread(threadId);
      const editScope = followupEditAttachmentScope(threadId);
      const cancelledIds: string[] = [];

      installTestTransports({
        agent: {
          cancelStagedAttachment: async (stagedId) => {
            cancelledIds.push(stagedId);
          },
          deleteThread: async () => ({
            threadId,
            stoppedActiveTurn: false,
            closedPendingInteractions: 0,
            reclaimedPages: 1,
            worktreeRemoval: null,
          }),
          archiveThread: async () => ({ ...thread, archivedAt: 2_000 }),
        },
      });

      const dispose = startShellLifecycleForTests();
      try {
        // Seed main composer attachment + follow-up edit scope attachment.
        useComposerAttachmentStore
          .getState()
          .replaceScopeItems(threadId, [
            makeReadyAttachment("att-main", "staged-main-1"),
          ]);
        useComposerAttachmentStore
          .getState()
          .replaceScopeItems(editScope, [
            makeReadyAttachment("att-edit", "staged-edit-1"),
          ]);

        // Seed an active edit session with one already-claimed attachment and one newly staged attachment.
        useFollowupQueueStore.getState().startEditing(threadId, {
          id: "fq-1",
          prompt: "queued msg 1",
          richPromptJson: null,
          references: [],
          skills: [],
          attachments: [
            {
              id: "claimed-orig-1",
              fileName: "orig.txt",
              mimeType: "text/plain",
              sizeBytes: 12,
              source: "picker",
              delivery: "path_reference",
              claimedPath: "/claimed/orig.txt",
              thumbnailDataUrl: null,
            },
          ],
          createdAt: 1,
          updatedAt: 1,
        });
        useComposerAttachmentStore
          .getState()
          .replaceScopeItems(editScope, [
            makeReadyAttachment("att-edit", "staged-edit-1"),
            makeReadyAttachment("claimed:claimed-orig-1", "claimed-orig-1"),
          ]);

        // Seed pending provider switch draft.
        useProviderSwitchStore.setState({
          draftsByThread: {
            [threadId]: {
              targetInstanceId: "codex",
              targetDisplayName: "Codex",
              targetProvider: "codex",
              targetModelId: null,
              targetReasoningEffort: null,
              carryContext: true,
              isRepairMode: false,
              preview: null,
              loadingPreview: false,
              previewError: null,
              committing: false,
              commitError: null,
            },
          },
        });

        const queryClient = new QueryClient();
        if (mode === "delete") {
          await deleteWorkspaceThread(thread, { queryClient });
        } else {
          await archiveWorkspaceThread(thread, { queryClient });
        }
        await Promise.resolve();

        expect(
          useFollowupQueueStore.getState().editingByThread[threadId],
        ).toBeUndefined();
        expect(
          useComposerAttachmentStore.getState().scopes[threadId],
        ).toBeUndefined();
        expect(
          useComposerAttachmentStore.getState().scopes[editScope],
        ).toBeUndefined();
        expect(
          useProviderSwitchStore.getState().draftsByThread[threadId],
        ).toBeUndefined();
        expect([...cancelledIds].sort()).toEqual([
          "staged-edit-1",
          "staged-main-1",
        ]);
      } finally {
        dispose();
      }
    }
  });

  test("registers a single global provider auth listener in shellRuntime and skips archived-thread invalidation on turn metadata changes", async () => {
    const authChannel = createEventChannel<ProviderAuthChangedEvent>();
    let subscribeAuthCalls = 0;
    installTestTransports({
      shell: {
        subscribeProviderAuthChanged: async (listener) => {
          subscribeAuthCalls += 1;
          return authChannel.subscribe(listener);
        },
      },
    });

    const invalidateSpy = spyOn(appQueryClient, "invalidateQueries");
    const dispose = subscribeProviderAuthInvalidation(appQueryClient);
    try {
      await Promise.resolve();
      expect(subscribeAuthCalls).toBe(1);

      authChannel.emit({ instanceId: "claude", providerKind: "claude" });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: providerProbeQueryKey("claude"),
      });

      invalidateSpy.mockClear();
      dispose();
      authChannel.emit({ instanceId: "codex", providerKind: "codex" });
      expect(invalidateSpy).not.toHaveBeenCalled();
    } finally {
      invalidateSpy.mockRestore();
      dispose();
    }

    // Turn metadata changes invalidate active threads only, never archived threads.
    let emitStream: ((message: StreamMessage) => void) | null = null;
    installTestTransports({
      agent: {
        subscribeThread: async (_threadId, onMessage) => {
          emitStream = onMessage;
          return { subscriptionId: "sub-meta", unsubscribe: async () => {} };
        },
      },
    });
    const invalidatedKeys: unknown[] = [];
    const fakeClient = {
      invalidateQueries: async (filters?: { queryKey?: unknown }) => {
        invalidatedKeys.push(filters?.queryKey);
      },
    };
    const stopMeta = subscribeThreadMetadataInvalidation(fakeClient);
    try {
      await threadProjectionStore.getState().activateThread("thread-meta-1");
      if (!emitStream) throw new Error("expected active stream listener");
      const emit: (message: StreamMessage) => void = emitStream;
      emit({
        type: "snapshot",
        snapshot: {
          thread: makeCleanupThread("thread-meta-1"),
          seq: 1,
          turns: [],
          requests: [],
          plan: null,
          capabilities: null,
          notices: [],
          olderCursor: null,
          hasMoreHistory: false,
          totalTurnCount: 0,
          compactionStarting: false,
          queuedFollowups: [],
          followupPauseReason: null,
          pendingImmediateFollowupId: null,
        },
      });
      emit({
        type: "event",
        seq: 2,
        change: {
          type: "threadMetadataUpdated",
          title: "Updated title",
          isTitleLocked: true,
          pinnedAt: null,
          archivedAt: null,
          permissionMode: "read_only",
          modelId: null,
          reasoningEffort: null,
        },
      });
      expect(invalidatedKeys).toContainEqual(THREADS_QUERY_KEY);
      expect(invalidatedKeys).not.toContainEqual(ARCHIVED_THREADS_QUERY_KEY);
    } finally {
      stopMeta();
      await threadProjectionStore.getState().evictThread("thread-meta-1");
    }
  });

  test("subscribes to background auto-archive events, clears stale activity and drafts, reconciles projections, and invalidates queries", async () => {
    const autoArchiveChannel = createEventChannel<ThreadsAutoArchivedEvent>();
    let emitStream: ((message: StreamMessage) => void) | null = null;
    const fetchedSnapshotThreadIds: string[] = [];
    installTestTransports({
      shell: {
        subscribeThreadsAutoArchived: autoArchiveChannel.subscribe,
      },
      agent: {
        subscribeThread: async (_threadId, onMessage) => {
          emitStream = onMessage;
          return { subscriptionId: "sub-auto", unsubscribe: async () => {} };
        },
        fetchThreadSnapshot: async (threadId) => {
          fetchedSnapshotThreadIds.push(threadId);
          return {
            thread: {
              ...makeCleanupThread(threadId),
              archivedAt: 1_700_000_000_000,
            },
            seq: 2,
            turns: [],
            requests: [],
            plan: null,
            capabilities: null,
            notices: [],
            olderCursor: null,
            hasMoreHistory: false,
            totalTurnCount: 0,
            compactionStarting: false,
            queuedFollowups: [],
            followupPauseReason: null,
            pendingImmediateFollowupId: null,
          };
        },
      },
    });
    useThreadActivityStore.setState({
      unreadOutcomeByThreadId: { "t-auto-1": "completed" },
      unreadOrder: ["t-auto-1"],
    });
    useDraftStore.getState().setThreadDraft("t-auto-1", "stale draft");
    useDraftStore.getState().setThreadSendError("t-auto-1", "stale error");

    const invalidatedKeys: unknown[] = [];
    const fakeClient = {
      invalidateQueries: async (filters?: { queryKey?: unknown }) => {
        invalidatedKeys.push(filters?.queryKey);
      },
    };
    const dispose = subscribeThreadsAutoArchivedInvalidation(fakeClient);
    try {
      // Seed a cached non-active projection so eviction can be verified.
      await threadProjectionStore.getState().activateThread("t-auto-1");
      if (!emitStream) throw new Error("expected stream listener");
      const emit: (message: StreamMessage) => void = emitStream;
      emit({
        type: "snapshot",
        snapshot: {
          thread: makeCleanupThread("t-auto-1"),
          seq: 1,
          turns: [],
          requests: [],
          plan: null,
          capabilities: null,
          notices: [],
          olderCursor: null,
          hasMoreHistory: false,
          totalTurnCount: 0,
          compactionStarting: false,
          queuedFollowups: [],
          followupPauseReason: null,
          pendingImmediateFollowupId: null,
        },
      });
      await threadProjectionStore.getState().activateThread("t-active-1");
      expect("t-auto-1" in threadProjectionStore.getState().projections).toBe(
        true,
      );

      await Promise.resolve();
      autoArchiveChannel.emit({ threadIds: ["t-auto-1"] });

      expect(
        useThreadActivityStore.getState().unreadOutcomeByThreadId["t-auto-1"],
      ).toBeUndefined();
      expect(useDraftStore.getState().threadDrafts["t-auto-1"]).toBeUndefined();
      expect(
        useDraftStore.getState().threadSendErrors["t-auto-1"],
      ).toBeUndefined();
      expect("t-auto-1" in threadProjectionStore.getState().projections).toBe(
        false,
      );
      expect(fetchedSnapshotThreadIds).toEqual([]);
      expect(invalidatedKeys).toContainEqual(THREADS_QUERY_KEY);
      expect(invalidatedKeys).toContainEqual(ARCHIVED_THREADS_QUERY_KEY);
      expect(invalidatedKeys).toContainEqual(WORKSPACES_QUERY_KEY);

      // Auto-archiving the currently active thread triggers an authoritative snapshot refresh.
      autoArchiveChannel.emit({ threadIds: ["t-active-1"] });
      await Promise.resolve();
      expect(fetchedSnapshotThreadIds).toEqual(["t-active-1"]);

      invalidatedKeys.length = 0;
      dispose();
      autoArchiveChannel.emit({ threadIds: ["t-auto-2"] });
      expect(invalidatedKeys).toEqual([]);
    } finally {
      dispose();
      await threadProjectionStore.getState().evictThread("t-active-1");
      await threadProjectionStore.getState().evictThread("t-auto-1");
      useDraftStore.getState().reset();
    }
  });
});

describe("subscribeCliWorkspaceLaunches", () => {
  test("consumes buffered cold-start workspace launch and handles warm-start live events until disposed", async () => {
    const launchChannel = createEventChannel<WorkspaceLaunchRequestedEvent>();
    const registeredPaths: string[] = [];
    let pendingLaunch: WorkspaceLaunchRequestedEvent | null = {
      path: "/repos/cold-workspace",
    };

    installTestTransports({
      agent: {
        registerWorkspace: async (path: string): Promise<Workspace> => {
          registeredPaths.push(path);
          return {
            id: path.includes("warm") ? "ws-warm" : "ws-cold",
            name: path.split("/").pop() ?? "repo",
            path,
            available: true,
            isGitRepo: true,
            gitBranch: "main",
            lastOpenedAt: Date.now(),
            defaultInstanceId: null,
            defaultModelId: null,
            defaultPermissionMode: null,
            autoRunWorktreeSetup: false,
          };
        },
      },
      shell: {
        subscribeWorkspaceLaunchRequested: launchChannel.subscribe,
        takePendingWorkspaceLaunch: async () => {
          const next = pendingLaunch;
          pendingLaunch = null;
          return next;
        },
      },
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = spyOn(queryClient, "invalidateQueries");
    useNavigationStore.setState({
      activeView: "settings",
      activeWorkspaceId: null,
      activeThreadId: "old-thread",
    });

    const dispose = subscribeCliWorkspaceLaunches(queryClient);
    try {
      // Allow cold-start listener attachment + takePendingWorkspaceLaunch + registerWorkspace to settle.
      await new Promise<void>((resolve) => setTimeout(resolve, 10));

      expect(registeredPaths).toEqual(["/repos/cold-workspace"]);
      expect(useNavigationStore.getState().activeView).toBe("home");
      expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-cold");
      expect(useNavigationStore.getState().activeThreadId).toBeNull();
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: WORKSPACES_QUERY_KEY,
      });

      // Warm-start event while in Settings jumps straight to Home with the new workspace selected.
      useNavigationStore.setState({ activeView: "settings" });
      launchChannel.emit({ path: "/repos/warm-workspace" });
      await new Promise<void>((resolve) => setTimeout(resolve, 10));

      expect(registeredPaths).toEqual([
        "/repos/cold-workspace",
        "/repos/warm-workspace",
      ]);
      expect(useNavigationStore.getState().activeView).toBe("home");
      expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-warm");

      // After disposal, subsequent launch events are ignored cleanly.
      dispose();
      launchChannel.emit({ path: "/repos/after-dispose" });
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(registeredPaths).toEqual([
        "/repos/cold-workspace",
        "/repos/warm-workspace",
      ]);
    } finally {
      dispose();
      invalidateSpy.mockRestore();
    }
  });

  test("preserves cold-start CLI workspace launch across StrictMode double-mount when Mount 1 unmounts mid-take", async () => {
    const launchChannel = createEventChannel<WorkspaceLaunchRequestedEvent>();
    const registeredPaths: string[] = [];
    let pendingLaunch: WorkspaceLaunchRequestedEvent | null = {
      path: "/repos/strictmode-cold",
    };
    let resolveFirstTake!: (
      event: WorkspaceLaunchRequestedEvent | null,
    ) => void;
    let takeCallCount = 0;

    installTestTransports({
      agent: {
        registerWorkspace: async (path: string): Promise<Workspace> => {
          registeredPaths.push(path);
          return {
            id: "ws-strictmode-cold",
            name: "strictmode-cold",
            path,
            available: true,
            isGitRepo: true,
            gitBranch: "main",
            lastOpenedAt: Date.now(),
            defaultInstanceId: null,
            defaultModelId: null,
            defaultPermissionMode: null,
            autoRunWorktreeSetup: false,
          };
        },
      },
      shell: {
        subscribeWorkspaceLaunchRequested: launchChannel.subscribe,
        takePendingWorkspaceLaunch: () => {
          takeCallCount += 1;
          const next = pendingLaunch;
          pendingLaunch = null;
          if (takeCallCount === 1) {
            return new Promise<WorkspaceLaunchRequestedEvent | null>(
              (resolve) => {
                resolveFirstTake = () => resolve(next);
              },
            );
          }
          return Promise.resolve(next);
        },
      },
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    useNavigationStore.setState({
      activeView: "settings",
      activeWorkspaceId: null,
      activeThreadId: "old-thread",
    });

    // StrictMode Mount 1 subscribes and invokes host `.take()`, then immediately unmounts before IPC resolves.
    const disposeFirst = subscribeCliWorkspaceLaunches(queryClient);
    await Promise.resolve();
    expect(takeCallCount).toBe(1);
    disposeFirst();

    // StrictMode Mount 2 re-subscribes; host queue is already empty (`null`).
    const disposeSecond = subscribeCliWorkspaceLaunches(queryClient);
    try {
      await Promise.resolve();
      expect(takeCallCount).toBe(2);

      // Mount 1's consumed cold-start target resolves and MUST still open the workspace.
      resolveFirstTake({ path: "/repos/strictmode-cold" });
      await new Promise<void>((resolve) => setTimeout(resolve, 10));

      expect(registeredPaths).toEqual(["/repos/strictmode-cold"]);
      expect(useNavigationStore.getState().activeView).toBe("home");
      expect(useNavigationStore.getState().activeWorkspaceId).toBe(
        "ws-strictmode-cold",
      );
      expect(useNavigationStore.getState().activeThreadId).toBeNull();
    } finally {
      disposeSecond();
    }
  });

  test("surfaces error toast when takePendingWorkspaceLaunch rejects instead of swallowing silently", async () => {
    const launchChannel = createEventChannel<WorkspaceLaunchRequestedEvent>();
    installTestTransports({
      shell: {
        subscribeWorkspaceLaunchRequested: launchChannel.subscribe,
        takePendingWorkspaceLaunch: async () => {
          throw new Error("cli launch queue unavailable");
        },
      },
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const toasts = createToastCapture();
    const dispose = subscribeCliWorkspaceLaunches(queryClient);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(toasts.latestError()).toContain("cli launch queue unavailable");
    } finally {
      dispose();
      toasts.dispose();
    }
  });
});
