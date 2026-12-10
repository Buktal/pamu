/**
 * Unit tests for `shellRuntime` (global shell shortcut registration, store-driven modal predicates,
 * native menu action routing) and `useLifecycleStore.subscribe()` disposal safety.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { RuntimeExitSummary } from "@pamu/contracts";
import { gitWorkflowStore } from "@/features/git/workflow/gitWorkflowStore";
import { pullRequestStore } from "@/features/pull-requests";
import { useLifecycleStore } from "@/features/shell/lifecycle/lifecycleStore";
import {
  registerGlobalShellShortcuts,
  registerShellModalPredicates,
  subscribeHostMenuActions,
  subscribeSettingsLanguageSync,
} from "@/features/shell/lifecycle/shellRuntime";
import { useTerminalStore } from "@/features/terminal/terminalStore";
import { useUpdaterStore } from "@/features/updater/updaterStore";
import i18n, { extractErrorMessage } from "@/i18n";
import { createShortcutRegistry } from "@/lib/shortcuts";
import {
  isBlockingModalOpen,
  registerNoticeErrorFormatter,
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useNoticeStore,
  useSettingsStore,
} from "@/state";
import { resetPullRequestStoreForTests } from "../../support/resetPullRequestStore";
import {
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";
import { resetUpdaterStoreForTesting } from "../updater/resetUpdaterStore";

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
  resetTestTransports();
  resetUpdaterStoreForTesting();
  useDialogStore.getState().reset();
  useTerminalStore.getState().resetForTests();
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
  test("dispatches global shell shortcuts, gates close-view on Settings & modal state, and respects canShowTerminal", () => {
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

      // Mod+Q triggers host exit request.
      registry.dispatch(keyEvent({ key: "q", ctrlKey: true }), {
        platform: "windows",
        modalOpen: false,
      });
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

describe("registerShellModalPredicates & subscribeHostMenuActions", () => {
  test("observes updater, exit, and git-workflow modals via isBlockingModalOpen", () => {
    const dispose = registerShellModalPredicates();
    try {
      expect(isBlockingModalOpen()).toBe(false);

      useUpdaterStore.setState({ dialogOpen: true });
      expect(isBlockingModalOpen()).toBe(true);
      useUpdaterStore.setState({ dialogOpen: false });
      expect(isBlockingModalOpen()).toBe(false);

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
        activeMcpToolCalls: [],
        activeInstallerTasks: [],
        activeMcpServers: 0,
      });
      expect(isBlockingModalOpen()).toBe(true);
      useLifecycleStore.setState({ exitPrompt: null });
      expect(isBlockingModalOpen()).toBe(false);

      gitWorkflowStore.setState({ commitDialogOpen: true });
      expect(isBlockingModalOpen()).toBe(true);
      gitWorkflowStore.setState({ commitDialogOpen: false });
      expect(isBlockingModalOpen()).toBe(false);

      gitWorkflowStore.setState({ pushDialogOpen: true });
      expect(isBlockingModalOpen()).toBe(true);
      gitWorkflowStore.setState({ pushDialogOpen: false });
      expect(isBlockingModalOpen()).toBe(false);

      pullRequestStore.setState({ dialogOpen: true });
      expect(isBlockingModalOpen()).toBe(true);
      pullRequestStore.setState({ dialogOpen: false });
      expect(isBlockingModalOpen()).toBe(false);
    } finally {
      dispose();
    }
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
      activeMcpToolCalls: [],
      activeInstallerTasks: [],
      activeMcpServers: 0,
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
      activeMcpToolCalls: [],
      activeInstallerTasks: [],
      activeMcpServers: 0,
    });
    settlingChannel.emit(undefined);
    expect(useLifecycleStore.getState().exitPrompt).toBeNull();
    expect(useLifecycleStore.getState().exitSettling).toBe(false);
  });
});

describe("subscribeSettingsLanguageSync & notice error formatter wiring", () => {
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

  test("formats structured CommandFailure errors via registered localized notice formatter", async () => {
    const { CommandFailure } = await import("@/agent/errors");
    const dispose = registerNoticeErrorFormatter(extractErrorMessage);
    try {
      await i18n.changeLanguage("en-US");
      useNoticeStore.getState().setErrorFromUnknown(
        new CommandFailure({
          code: "storage_quota_exceeded",
          errorId: "123e4567-e89b-12d3-a456-426614174000",
          message: "后端中文兜底",
        }),
        "errors.saveSettingsFailed",
      );
      expect(useNoticeStore.getState().errorMessage).toContain("storage quota");
      expect(useNoticeStore.getState().errorMessage).toContain(
        "Pamu Error ID: 123e4567-e89b-12d3-a456-426614174000",
      );
    } finally {
      dispose();
      useNoticeStore.getState().reset();
      await i18n.changeLanguage("zh-CN");
    }
  });
});
