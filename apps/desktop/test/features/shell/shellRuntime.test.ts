/**
 * Unit tests for `shellRuntime` (global shell shortcut registration, store-driven modal predicates,
 * native menu action routing) and `useLifecycleStore.subscribe()` disposal safety.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { RuntimeExitSummary } from "@pamu/contracts";
import { resetUpdaterStoreForTesting } from "#test/features/updater/resetUpdaterStore";
import {
  resetTerminalStoreForTests,
  startShellLifecycleForTests,
  stopShellLifecycleForTests,
} from "#test/support/resetAppState";
import { resetPullRequestStoreForTests } from "#test/support/resetPullRequestStore";
import {
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { threadProjectionStore } from "@/agent/projection";
import { useUpdaterStore } from "@/features/settings/updater/updaterStore";
import {
  registerGlobalShellShortcuts,
  subscribeHostMenuActions,
  subscribeSettingsLanguageSync,
} from "@/features/shell/lifecycle/shellRuntime";
import { useTerminalStore } from "@/features/terminal/terminalStore";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import { useQuestionDraftStore } from "@/features/threads/interactions/questionDraftStore";
import { workspaceWriteLeaseStore } from "@/features/workspace/git/writeLeaseStore";
import { gitWorkflowStore } from "@/features/workspace/git-workflow/gitWorkflowStore";
import { pullRequestStore } from "@/features/workspace/pull-requests";
import i18n from "@/i18n";
import { createExecutionRootTarget } from "@/lib/executionRoot";
import { createShortcutRegistry } from "@/lib/shortcuts";
import {
  isBlockingModalOpen,
  useDialogStore,
  useDraftStore,
  useLayoutStore,
  useLifecycleStore,
  useNavigationStore,
  useSettingsStore,
  useThreadActivityStore,
  useWorkbenchSyncStore,
} from "@/state";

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
  useDialogStore.getState().reset();
  useDraftStore.getState().reset();
  useWorkbenchSyncStore.getState().reset();
  useThreadActivityStore.getState().reset();
  useComposerAttachmentStore.getState().resetAll();
  workspaceWriteLeaseStore.getState().reset();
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
    sidePaneTab: "files",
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
      expect(useDialogStore.getState().searchDialogOpen).toBe(true);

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

      // Mod+Q flushes drafts and triggers host exit request.
      registry.dispatch(keyEvent({ key: "q", ctrlKey: true }), {
        platform: "windows",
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
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      activeGitDeliveries: [],
      activeCompactions: [],
      activeWorktreeCreations: [],
      activeCheckpointRestores: [],
      activeTerminals: [],
      activeLocalGitWrites: [],
    });
    expect(useDialogStore.getState().activeModalScopes.size).toBe(0);
    expect(isBlockingModalOpen()).toBe(false);

    // Single OverlayModalScope registration controls blocking state cleanly.
    useDialogStore.getState().enterModalScope("overlay-dialog:modal-1");
    expect(useDialogStore.getState().activeModalScopes.size).toBe(1);
    expect(isBlockingModalOpen()).toBe(true);
    useDialogStore.getState().leaveModalScope("overlay-dialog:modal-1");
    expect(useDialogStore.getState().activeModalScopes.size).toBe(0);
    expect(isBlockingModalOpen()).toBe(false);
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

    menuChannel.emit("toggle-sidebar");
    expect(useLayoutStore.getState().sidebarOpen).toBe(false);

    dispose();
    menuChannel.emit("toggle-sidebar");
    expect(useLayoutStore.getState().sidebarOpen).toBe(false);
  });
});

describe("useLifecycleStore.subscribe disposal safety", () => {
  test("subscribes to exit prompt & settling events and ignores events after disposal", async () => {
    const promptChannel = createEventChannel<RuntimeExitSummary>();
    const settlingChannel = createEventChannel<void>();
    installTestTransports({
      shell: {
        subscribeExitPrompt: promptChannel.subscribe,
        subscribeExitSettling: settlingChannel.subscribe,
      },
    });

    const dispose = await useLifecycleStore.getState().subscribe();
    promptChannel.emit({
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      activeGitDeliveries: [],
      activeCompactions: [],

      activeWorktreeCreations: [],
      activeCheckpointRestores: [],
      activeTerminals: [],
      activeLocalGitWrites: [],
    });
    expect(useLifecycleStore.getState().exitPrompt).not.toBeNull();

    settlingChannel.emit(undefined);
    expect(useLifecycleStore.getState().exitSettling).toBe(true);

    dispose();
    useLifecycleStore.setState({ exitPrompt: null, exitSettling: false });
    promptChannel.emit({
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      activeGitDeliveries: [],
      activeCompactions: [],

      activeWorktreeCreations: [],
      activeCheckpointRestores: [],
      activeTerminals: [],
      activeLocalGitWrites: [],
    });
    settlingChannel.emit(undefined);
    expect(useLifecycleStore.getState().exitPrompt).toBeNull();
    expect(useLifecycleStore.getState().exitSettling).toBe(false);
  });

  test("rolls back fulfilled exit-prompt listener and disables active guard when subscribeExitSettling rejects", async () => {
    const promptChannel = createEventChannel<RuntimeExitSummary>();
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
    promptChannel.emit({
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      activeGitDeliveries: [],
      activeCompactions: [],
      activeWorktreeCreations: [],
      activeCheckpointRestores: [],
      activeTerminals: [],
      activeLocalGitWrites: [],
    });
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
