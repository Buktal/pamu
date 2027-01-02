/**
 * Tests for the desktop updater Zustand store, live state subscription,
 * and safe-exit confirmation handoff (`needs_confirmation` -> confirmed install).
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { DesktopUpdateState, RuntimeExitSummary } from "@pamu/contracts";
import { resetUpdaterStoreForTesting } from "#test/support/resetAppState";
import {
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  formatDownloadBytes,
  formatDownloadProgressSummary,
  resolveExternalDownloadUrl,
  resolveUpdaterBannerMessage,
  shouldShowTitleBarUpdatePill,
} from "@/features/settings/updater/updaterFormat";
import { useUpdaterStore } from "@/features/settings/updater/updaterStore";
import { useLifecycleStore } from "@/state";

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
    messageCode: null,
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
        ackExitPrompt: async () => {},
        ackDraftsFlushed: async () => {},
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
    await useLifecycleStore.getState().cancelExit();
    expect(useLifecycleStore.getState().exitPrompt).toBeNull();
  });

  test("unlocks dialog dismissal by transitioning to error when installUpdateAndRestart rejects during preparing", async () => {
    installTestTransports({
      shell: {
        installUpdateAndRestart: async () => {
          throw new Error("installer binary vanished");
        },
      },
    });

    useUpdaterStore.setState({
      dialogOpen: true,
      state: makeUpdateState({
        status: "preparing",
        availableVersion: "0.2.0",
        downloadedVersion: "0.2.0",
      }),
    });
    // Locked while preparing.
    useUpdaterStore.getState().setDialogOpen(false);
    expect(useUpdaterStore.getState().dialogOpen).toBe(true);

    const outcome = await useUpdaterStore
      .getState()
      .installUpdateAndRestart(true);
    expect(outcome).toMatchObject({
      kind: "failed",
      state: {
        status: "error",
        errorContext: "install",
      },
    });
    expect(useUpdaterStore.getState().state.status).toBe("error");
    expect(useUpdaterStore.getState().state.errorContext).toBe("install");

    // Once transitioned to error, user can dismiss the dialog cleanly.
    useUpdaterStore.getState().setDialogOpen(false);
    expect(useUpdaterStore.getState().dialogOpen).toBe(false);
  });

  test("clears stale messageCode and errorId across check, download, and install catch blocks", async () => {
    installTestTransports({
      shell: {
        checkForUpdates: async () => {
          throw new Error("fresh check failure");
        },
        downloadUpdate: async () => {
          throw {
            code: "io_error",
            detail: "disk read failed",
            errorId: "new-download-err",
          };
        },
        installUpdateAndRestart: async () => {
          throw new Error("fresh install failure");
        },
      },
    });

    const stale = makeUpdateState({
      status: "error",
      availableVersion: "0.2.0",
      messageCode: "data_action_in_progress",
      message: "stale message",
      errorId: "stale-err-id",
    });

    useUpdaterStore.setState({ state: stale });
    const afterCheck = await useUpdaterStore.getState().checkForUpdates();
    expect(afterCheck.messageCode).toBeNull();
    expect(afterCheck.errorId).toBeNull();
    expect(afterCheck.message).toBe("fresh check failure");
    expect(resolveUpdaterBannerMessage(afterCheck, (k) => k)).toBe(
      "fresh check failure",
    );

    useUpdaterStore.setState({ state: stale });
    const afterDownload = await useUpdaterStore.getState().downloadUpdate();
    expect(afterDownload.messageCode).toBeNull();
    expect(afterDownload.errorId).toBe("new-download-err");
    expect(afterDownload.errorContext).toBe("download");

    useUpdaterStore.setState({ state: stale });
    const afterInstall = await useUpdaterStore
      .getState()
      .installUpdateAndRestart(true);
    expect(afterInstall.kind).toBe("failed");
    if (afterInstall.kind === "failed") {
      expect(afterInstall.state.messageCode).toBeNull();
      expect(afterInstall.state.errorId).toBeNull();
      expect(afterInstall.state.message).toBe("fresh install failure");
      expect(afterInstall.state.errorContext).toBe("install");
    }
  });
});
