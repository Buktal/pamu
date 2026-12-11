/**
 * Verifies desktop auto-updater transport seam, runtime event guard, scoped transport routing,
 * and `autoCheckUpdates` persistence/rollback in `settingsStore`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  AUTO_UPDATE_CHECK_INTERVAL_MS,
  AUTO_UPDATE_STARTUP_DELAY_MS,
  type DesktopSettings,
  type DesktopUpdateInstallOutcome,
  type DesktopUpdateState,
  UPDATER_STATE_EVENT,
} from "@pamu/contracts";
import {
  applySettingsPatch,
  checkForUpdates,
  DEFAULT_DESKTOP_SETTINGS,
  downloadUpdate,
  getDesktopSettings,
  getUpdateState,
  installUpdateAndRestart,
  isDesktopUpdateState,
  subscribeUpdateState,
} from "@/agent/shell";
import { useNoticeStore, useSettingsStore } from "@/state";
import {
  createCommandFailure,
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "../support/transportHarness";

afterEach(() => {
  resetTestTransports();
  useSettingsStore.setState({ settings: DEFAULT_DESKTOP_SETTINGS });
  useNoticeStore.getState().reset();
});

describe("updater transport seam and type guards", () => {
  test("mirrors Rust updater constants and validates DesktopUpdateState payloads strictly", () => {
    expect(UPDATER_STATE_EVENT).toBe("pamu://updater-state");
    expect(AUTO_UPDATE_STARTUP_DELAY_MS).toBe(15_000);
    expect(AUTO_UPDATE_CHECK_INTERVAL_MS).toBe(6 * 60 * 60 * 1000);

    const valid: DesktopUpdateState = {
      status: "available",
      currentVersion: "0.1.0",
      availableVersion: "0.2.0",
      downloadedVersion: null,
      releaseNotes: "## Notes",
      releaseDate: "2026-11-28T00:00:00Z",
      downloadUrl: "https://github.com/Buktal/pamu/releases/latest",
      inAppUpdateSupported: true,
      packagingKind: "nsis",
      checkedAt: "2026-11-28T00:00:00Z",
      downloadProgress: {
        downloadedBytes: 512,
        totalBytes: 1024,
        percent: 50,
      },
      message: null,
      errorContext: null,
      errorId: null,
      canRetry: false,
      endpointOverridden: false,
    };

    expect(isDesktopUpdateState(valid)).toBe(true);
    expect(isDesktopUpdateState(null)).toBe(false);
    expect(isDesktopUpdateState({ ...valid, status: "bogus" })).toBe(false);
    expect(isDesktopUpdateState({ ...valid, packagingKind: "msi" })).toBe(
      false,
    );
    expect(
      isDesktopUpdateState({
        ...valid,
        downloadProgress: {
          downloadedBytes: "bad",
          totalBytes: null,
          percent: null,
        },
      }),
    ).toBe(false);
  });

  test("routes updater commands, live subscriptions, and safe-exit outcomes cleanly", async () => {
    const updateEvents = createEventChannel<DesktopUpdateState>();
    const availableState: DesktopUpdateState = {
      status: "available",
      currentVersion: "0.1.0",
      availableVersion: "0.2.0",
      downloadedVersion: null,
      releaseNotes: null,
      releaseDate: null,
      downloadUrl: null,
      inAppUpdateSupported: true,
      packagingKind: "appimage",
      checkedAt: null,
      downloadProgress: null,
      message: null,
      errorContext: null,
      errorId: null,
      canRetry: false,
      endpointOverridden: false,
    };
    const confirmedCalls: boolean[] = [];

    installTestTransports({
      shell: {
        getUpdateState: async () => availableState,
        subscribeUpdateState: updateEvents.subscribe,
        checkForUpdates: async () => availableState,
        downloadUpdate: async () => ({
          ...availableState,
          status: "downloaded",
          downloadedVersion: "0.2.0",
          downloadProgress: {
            downloadedBytes: 2048,
            totalBytes: 2048,
            percent: 100,
          },
          canRetry: true,
        }),
        installUpdateAndRestart: async (
          options,
        ): Promise<DesktopUpdateInstallOutcome> => {
          const confirmed = options?.confirmed ?? false;
          confirmedCalls.push(confirmed);
          if (!confirmed) {
            return {
              kind: "needs_confirmation",
              activeTurns: 1,
              pendingApprovals: 0,
              summary: {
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
              },
            };
          }
          return {
            kind: "started",
            state: {
              ...availableState,
              status: "installing",
              downloadedVersion: "0.2.0",
            },
          };
        },
      },
    });

    expect(await getUpdateState()).toEqual(availableState);

    const observed: DesktopUpdateState[] = [];
    const unlisten = await subscribeUpdateState((state) => {
      observed.push(state);
    });

    const downloading: DesktopUpdateState = {
      ...availableState,
      status: "downloading",
      downloadProgress: {
        downloadedBytes: 1024,
        totalBytes: 2048,
        percent: 50,
      },
    };
    updateEvents.emit(downloading);
    expect(observed).toEqual([downloading]);

    expect((await checkForUpdates()).status).toBe("available");
    expect((await downloadUpdate()).status).toBe("downloaded");
    expect((await installUpdateAndRestart()).kind).toBe("needs_confirmation");
    expect((await installUpdateAndRestart({ confirmed: true })).kind).toBe(
      "started",
    );
    expect(confirmedCalls).toEqual([false, true]);

    unlisten();
    updateEvents.emit({ ...downloading, status: "downloaded" });
    expect(observed).toHaveLength(1);
  });
});

describe("autoCheckUpdates setting persistence and rollback", () => {
  test("defaults autoCheckUpdates to true, persists toggles, and rolls back on host error", async () => {
    expect(DEFAULT_DESKTOP_SETTINGS.autoCheckUpdates).toBe(true);
    expect(
      applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, { autoCheckUpdates: false })
        .autoCheckUpdates,
    ).toBe(false);

    let persisted: DesktopSettings = DEFAULT_DESKTOP_SETTINGS;
    let shouldFailSave = false;
    installTestTransports({
      shell: {
        getDesktopSettings: async () => persisted,
        updateDesktopSettings: async (patch) => {
          if (shouldFailSave) {
            throw createCommandFailure("settings_io_error", "disk full");
          }
          persisted = applySettingsPatch(persisted, patch);
          return persisted;
        },
      },
    });

    const saved = await useSettingsStore.getState().setAutoCheckUpdates(false);
    expect(saved).toBe(true);
    expect(useSettingsStore.getState().settings.autoCheckUpdates).toBe(false);
    expect((await getDesktopSettings()).autoCheckUpdates).toBe(false);

    shouldFailSave = true;
    const failed = await useSettingsStore.getState().setAutoCheckUpdates(true);
    expect(failed).toBe(false);
    expect(useSettingsStore.getState().settings.autoCheckUpdates).toBe(false);
    expect(useNoticeStore.getState().errorKey).toBe(
      "errors.saveSettingsFailed",
    );
  });
});
