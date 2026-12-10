/**
 * Tests for the desktop updater Zustand store, live state subscription,
 * safe-exit confirmation handoff (`needs_confirmation` -> confirmed install),
 * and the 15-second delayed silent startup update check scheduler.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  AUTO_UPDATE_STARTUP_DELAY_MS,
  type DesktopUpdateState,
  type RuntimeExitSummary,
} from "@pamu/contracts";
import { useLifecycleStore } from "@/features/shell/lifecycle/lifecycleStore";
import {
  formatDownloadBytes,
  formatDownloadProgressSummary,
  resolveExternalDownloadUrl,
  shouldShowTitleBarUpdatePill,
} from "@/features/updater/updaterFormat";
import {
  createStartupUpdateCheckScheduler,
  useUpdaterStore,
} from "@/features/updater/updaterStore";
import {
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";
import { resetUpdaterStoreForTesting } from "./resetUpdaterStore";

// Builds a baseline DesktopUpdateState snapshot for deterministic updater store tests.
function makeUpdateState(
  overrides: Partial<DesktopUpdateState> = {},
): DesktopUpdateState {
  return {
    status: "idle",
    currentVersion: "0.1.0",
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: null,
    releaseDate: null,
    downloadUrl: null,
    inAppUpdateSupported: true,
    packagingKind: "nsis",
    checkedAt: null,
    downloadProgress: null,
    message: null,
    errorContext: null,
    errorId: null,
    canRetry: false,
    endpointOverridden: false,
    ...overrides,
  };
}

// Builds a synthetic RuntimeExitSummary containing active turns and pending approval requests.
function makeBusyExitSummary(): RuntimeExitSummary {
  return {
    shuttingDown: false,
    activeTurns: [
      {
        threadId: "thread-1",
        threadTitle: "Refactor updater pipeline",
        provider: "codex",
        turnId: "turn-1",
        status: "running",
        pendingRequests: 1,
      },
    ],
    pendingInteractions: [
      {
        threadId: "thread-1",
        threadTitle: "Refactor updater pipeline",
        turnId: "turn-1",
        requestId: "req-1",
        kind: "approval",
        summary: "Run cargo test --workspace",
      },
    ],
    activeGitDeliveries: [],
    activeCompactions: [],

    activeWorktreeCreations: [],
    activeCheckpointRestores: [],
    activeTerminals: [],
    activeLocalGitWrites: [],
    activeMcpToolCalls: [],
    activeInstallerTasks: [],
    activeMcpServers: 0,
  };
}

afterEach(() => {
  resetTestTransports();
  resetUpdaterStoreForTesting();
});

describe("useUpdaterStore lifecycle and safe-exit install flow", () => {
  test("hydrates state, receives subscribed live progress transitions, and unlocks/locks dialog across phases", async () => {
    const updateEvents = createEventChannel<DesktopUpdateState>();
    const initial = makeUpdateState({ status: "idle", packagingKind: "dmg" });
    installTestTransports({
      shell: {
        getUpdateState: async () => initial,
        subscribeUpdateState: updateEvents.subscribe,
      },
    });

    await useUpdaterStore.getState().hydrate();
    expect(useUpdaterStore.getState().hydrated).toBe(true);
    expect(useUpdaterStore.getState().state.status).toBe("idle");
    expect(useUpdaterStore.getState().state.packagingKind).toBe("dmg");

    const unlisten = await useUpdaterStore.getState().subscribe();

    const available = makeUpdateState({
      status: "available",
      availableVersion: "0.2.0",
      releaseNotes: "### Highlights\n- Signed auto-updater",
      releaseDate: "2026-11-28T00:00:00Z",
    });
    updateEvents.emit(available);
    expect(useUpdaterStore.getState().state).toEqual(available);
    expect(useUpdaterStore.getState().dialogOpen).toBe(false);

    useUpdaterStore.getState().setDialogOpen(true);
    expect(useUpdaterStore.getState().dialogOpen).toBe(true);

    // Preparing/installing locks the dialog so users cannot accidentally dismiss during host settlement.
    updateEvents.emit(
      makeUpdateState({
        status: "preparing",
        availableVersion: "0.2.0",
        downloadedVersion: "0.2.0",
      }),
    );
    useUpdaterStore.getState().setDialogOpen(false);
    expect(useUpdaterStore.getState().dialogOpen).toBe(true);

    // Returning to downloaded (e.g., on recoverable install error) unlocks dismissal again.
    updateEvents.emit(
      makeUpdateState({
        status: "downloaded",
        availableVersion: "0.2.0",
        downloadedVersion: "0.2.0",
        errorContext: "install",
        errorId: "PAMU-UPD-99",
        canRetry: true,
      }),
    );
    useUpdaterStore.getState().setDialogOpen(false);
    expect(useUpdaterStore.getState().dialogOpen).toBe(false);

    unlisten();
  });

  test("handles manual check, download, safe-exit needs_confirmation, and confirmed install handoff", async () => {
    const availableState = makeUpdateState({
      status: "available",
      availableVersion: "0.2.0",
      releaseNotes: "- Faster startup",
    });
    const downloadedState = makeUpdateState({
      status: "downloaded",
      availableVersion: "0.2.0",
      downloadedVersion: "0.2.0",
      releaseNotes: "- Faster startup",
    });
    const installingState = makeUpdateState({
      status: "installing",
      availableVersion: "0.2.0",
      downloadedVersion: "0.2.0",
    });
    const busySummary = makeBusyExitSummary();
    const installCalls: boolean[] = [];

    installTestTransports({
      shell: {
        checkForUpdates: async () => availableState,
        downloadUpdate: async () => downloadedState,
        installUpdateAndRestart: async (options) => {
          const confirmed = options?.confirmed === true;
          installCalls.push(confirmed);
          if (!confirmed) {
            return {
              kind: "needs_confirmation",
              activeTurns: busySummary.activeTurns.length,
              pendingApprovals: busySummary.pendingInteractions.length,
              summary: busySummary,
            };
          }
          return {
            kind: "started",
            state: installingState,
          };
        },
      },
    });

    const checked = await useUpdaterStore.getState().checkForUpdates();
    expect(checked.status).toBe("available");
    expect(useUpdaterStore.getState().state.availableVersion).toBe("0.2.0");

    const downloaded = await useUpdaterStore.getState().downloadUpdate();
    expect(downloaded.status).toBe("downloaded");
    expect(useUpdaterStore.getState().state.downloadedVersion).toBe("0.2.0");

    // First install attempt with confirmed=false surfaces pending confirmation without starting settlement.
    const firstOutcome = await useUpdaterStore
      .getState()
      .installUpdateAndRestart(false);
    expect(firstOutcome.kind).toBe("needs_confirmation");
    expect(installCalls).toEqual([false]);
    expect(useUpdaterStore.getState().pendingInstallConfirmation).toEqual({
      activeTurns: 1,
      pendingApprovals: 1,
      summary: busySummary,
    });
    expect(useUpdaterStore.getState().dialogOpen).toBe(true);

    // Confirming calls installUpdateAndRestart(true), clears confirmation state, and moves to installing.
    const secondOutcome = await useUpdaterStore
      .getState()
      .installUpdateAndRestart(true);
    expect(secondOutcome.kind).toBe("started");
    expect(installCalls).toEqual([false, true]);
    expect(useUpdaterStore.getState().pendingInstallConfirmation).toBeNull();
    expect(useUpdaterStore.getState().state.status).toBe("installing");
  });

  test("preserves retryable error state when install handoff fails before restart", async () => {
    const failedState = makeUpdateState({
      status: "downloaded",
      availableVersion: "0.2.0",
      downloadedVersion: "0.2.0",
      message: "Installer launch failed",
      errorContext: "install",
      errorId: "PAMU-ERR-404",
      canRetry: true,
    });
    installTestTransports({
      shell: {
        installUpdateAndRestart: async () => ({
          kind: "failed",
          state: failedState,
        }),
      },
    });

    const outcome = await useUpdaterStore
      .getState()
      .installUpdateAndRestart(true);
    expect(outcome.kind).toBe("failed");
    expect(useUpdaterStore.getState().state.errorId).toBe("PAMU-ERR-404");
    expect(useUpdaterStore.getState().state.canRetry).toBe(true);
    expect(useUpdaterStore.getState().pendingInstallConfirmation).toBeNull();
  });
});

describe("startup 15-second delayed silent update check scheduler", () => {
  // Deterministic fake timer harness verifying exact 15s delay and cancellation.
  function createFakeTimers() {
    let nextId = 1;
    const active = new Map<number, { delay: number; fn: () => void }>();
    return {
      active,
      setTimeoutFn: (fn: () => void, delay: number) => {
        const id = nextId++;
        active.set(id, { delay, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: (handle: ReturnType<typeof setTimeout>) => {
        active.delete(handle as unknown as number);
      },
      fireAll: () => {
        const callbacks = [...active.values()].map((entry) => entry.fn);
        active.clear();
        for (const fn of callbacks) fn();
      },
    };
  }

  test("waits exact AUTO_UPDATE_STARTUP_DELAY_MS (15s), checks once silently, and never auto-downloads", () => {
    const timers = createFakeTimers();
    let checkCount = 0;
    let downloadCount = 0;

    const scheduler = createStartupUpdateCheckScheduler({
      delayMs: AUTO_UPDATE_STARTUP_DELAY_MS,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      checkForUpdates: async () => {
        checkCount += 1;
        return makeUpdateState({
          status: "available",
          availableVersion: "0.2.0",
        });
      },
    });
    installTestTransports({
      shell: {
        downloadUpdate: async () => {
          downloadCount += 1;
          return makeUpdateState({ status: "downloading" });
        },
      },
    });

    // Before hydration, nothing schedules.
    scheduler.sync({
      hydrated: false,
      autoCheckUpdates: true,
      desktopHost: true,
      updaterStatus: "idle",
    });
    expect(timers.active.size).toBe(0);

    // Once hydrated on desktop with autoCheckUpdates enabled, schedules exactly 15_000ms timer.
    scheduler.sync({
      hydrated: true,
      autoCheckUpdates: true,
      desktopHost: true,
      updaterStatus: "idle",
    });
    expect(timers.active.size).toBe(1);
    const scheduled = [...timers.active.values()][0];
    expect(scheduled?.delay).toBe(15_000);
    expect(checkCount).toBe(0);

    // Firing timer executes check once, never downloads, and never opens dialog.
    timers.fireAll();
    expect(checkCount).toBe(1);
    expect(downloadCount).toBe(0);
    expect(useUpdaterStore.getState().dialogOpen).toBe(false);

    // Subsequent syncs do not re-schedule another startup check in the same session.
    scheduler.sync({
      hydrated: true,
      autoCheckUpdates: true,
      desktopHost: true,
      updaterStatus: "up-to-date",
    });
    expect(timers.active.size).toBe(0);
  });

  test("does not check when autoCheckUpdates is false, outside desktop host, or when updater is disabled", () => {
    const timers = createFakeTimers();
    let checkCount = 0;
    const scheduler = createStartupUpdateCheckScheduler({
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      checkForUpdates: async () => {
        checkCount += 1;
        return makeUpdateState({ status: "up-to-date" });
      },
    });

    scheduler.sync({
      hydrated: true,
      autoCheckUpdates: false,
      desktopHost: true,
      updaterStatus: "idle",
    });
    scheduler.sync({
      hydrated: true,
      autoCheckUpdates: true,
      desktopHost: false,
      updaterStatus: "idle",
    });
    scheduler.sync({
      hydrated: true,
      autoCheckUpdates: true,
      desktopHost: true,
      updaterStatus: "disabled",
    });
    expect(timers.active.size).toBe(0);
    expect(checkCount).toBe(0);
  });

  test("cancels pending startup timer immediately when autoCheckUpdates is toggled off or component disposes", () => {
    const timers = createFakeTimers();
    let checkCount = 0;
    const scheduler = createStartupUpdateCheckScheduler({
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      checkForUpdates: async () => {
        checkCount += 1;
        return makeUpdateState({ status: "up-to-date" });
      },
    });

    scheduler.sync({
      hydrated: true,
      autoCheckUpdates: true,
      desktopHost: true,
      updaterStatus: "idle",
    });
    expect(timers.active.size).toBe(1);

    // User toggles autoCheckUpdates off before 15s elapses -> timer cancelled.
    scheduler.sync({
      hydrated: true,
      autoCheckUpdates: false,
      desktopHost: true,
      updaterStatus: "idle",
    });
    expect(timers.active.size).toBe(0);
    timers.fireAll();
    expect(checkCount).toBe(0);

    // Re-enabling schedules again, and dispose cancels cleanly.
    scheduler.sync({
      hydrated: true,
      autoCheckUpdates: true,
      desktopHost: true,
      updaterStatus: "idle",
    });
    expect(timers.active.size).toBe(1);
    scheduler.dispose();
    expect(timers.active.size).toBe(0);
    timers.fireAll();
    expect(checkCount).toBe(0);
  });
});

describe("updaterFormat helpers", () => {
  test("shows titlebar pill strictly for available, downloading, and downloaded states", () => {
    expect(shouldShowTitleBarUpdatePill("available")).toBe(true);
    expect(shouldShowTitleBarUpdatePill("downloading")).toBe(true);
    expect(shouldShowTitleBarUpdatePill("downloaded")).toBe(true);

    expect(shouldShowTitleBarUpdatePill("disabled")).toBe(false);
    expect(shouldShowTitleBarUpdatePill("idle")).toBe(false);
    expect(shouldShowTitleBarUpdatePill("checking")).toBe(false);
    expect(shouldShowTitleBarUpdatePill("up-to-date")).toBe(false);
    expect(shouldShowTitleBarUpdatePill("preparing")).toBe(false);
    expect(shouldShowTitleBarUpdatePill("installing")).toBe(false);
    expect(shouldShowTitleBarUpdatePill("error")).toBe(false);
  });

  test("formats download byte counts and progress summaries cleanly", () => {
    expect(formatDownloadBytes(512 * 1024)).toBe("512 KB");
    expect(formatDownloadBytes(12.5 * 1024 * 1024)).toBe("12.5 MB");
    expect(
      formatDownloadProgressSummary({
        downloadedBytes: 12 * 1024 * 1024,
        totalBytes: 48 * 1024 * 1024,
        percent: 25,
      }),
    ).toEqual({
      percent: 25,
      detailLabel: "12.0 MB / 48.0 MB (25%)",
    });
    expect(
      formatDownloadProgressSummary({
        downloadedBytes: 3.5 * 1024 * 1024,
        totalBytes: null,
        percent: null,
      }),
    ).toEqual({
      percent: 0,
      detailLabel: "3.5 MB",
    });
  });

  test("routes Linux .deb manual downloads to the GitHub Release tag page instead of .AppImage", () => {
    expect(
      resolveExternalDownloadUrl(
        makeUpdateState({
          status: "available",
          availableVersion: "0.2.0",
          inAppUpdateSupported: false,
          packagingKind: "deb",
          downloadUrl:
            "https://github.com/Buktal/pamu/releases/download/v0.2.0/Pamu_0.2.0_amd64.AppImage",
        }),
      ),
    ).toBe("https://github.com/Buktal/pamu/releases/tag/v0.2.0");
  });

  test("clears frontend exitSettling lock when update install fails and recovers", async () => {
    installTestTransports({
      shell: {
        cancelAppExit: async () => {},
      },
    });
    useLifecycleStore.setState({ exitSettling: false, exitPrompt: null });
    useLifecycleStore.getState().markExitSettling();
    expect(useLifecycleStore.getState().exitSettling).toBe(true);

    useUpdaterStore.getState().applyUpdateState(
      makeUpdateState({
        status: "installing",
        availableVersion: "0.2.0",
        downloadedVersion: "0.2.0",
        inAppUpdateSupported: true,
        packagingKind: "nsis",
      }),
    );
    useUpdaterStore.getState().applyUpdateState(
      makeUpdateState({
        status: "downloaded",
        availableVersion: "0.2.0",
        downloadedVersion: "0.2.0",
        inAppUpdateSupported: true,
        packagingKind: "nsis",
        errorContext: "install",
        errorId: "PAMU-INST-404",
        message: "Installer failed to launch",
        canRetry: true,
      }),
    );

    expect(useLifecycleStore.getState().exitSettling).toBe(false);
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
    await useLifecycleStore.getState().cancelExit();
    expect(useLifecycleStore.getState().exitPrompt).toBeNull();
  });
});
