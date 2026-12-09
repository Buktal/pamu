/**
 * Seam unit tests for the updater command shard `createUpdaterCommands(bridge)` of the desktop adapter.
 * Verifies exact IPC command names and payload shapes (including the `confirmed` default) for the
 * update state, check, download, and install-and-restart commands, plus the runtime event guard on
 * the updater state channel, all against the injectable in-memory `TauriBridge` without mocking
 * global modules.
 */
import { describe, expect, test } from "bun:test";
import { type DesktopUpdateState, UPDATER_STATE_EVENT } from "@pamu/contracts";
import { createUpdaterCommands } from "@/agent/tauri/host/updaterCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createUpdaterCommands", () => {
  test("sends exact command names and payload shapes for state, check, download, and install-and-restart commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createUpdaterCommands(fake.bridge);

    await commands.installUpdateAndRestart();
    await commands.installUpdateAndRestart({ confirmed: true });
    await commands.getUpdateState();
    await commands.checkForUpdates();
    await commands.downloadUpdate();

    expect(fake.invokes).toEqual([
      {
        command: "shell_install_update_and_restart",
        args: { confirmed: false },
      },
      {
        command: "shell_install_update_and_restart",
        args: { confirmed: true },
      },
      { command: "shell_get_update_state", args: undefined },
      { command: "shell_check_for_updates", args: undefined },
      { command: "shell_download_update", args: undefined },
    ]);
  });

  test("guards the updater state channel, dropping malformed payloads and forwarding valid ones", async () => {
    const fake = createFakeTauriBridge();
    const commands = createUpdaterCommands(fake.bridge);

    const updaterEvents: DesktopUpdateState[] = [];
    const unlisten = await commands.subscribeUpdateState((ev) =>
      updaterEvents.push(ev),
    );

    // Malformed payloads are ignored safely without invoking callbacks.
    fake.emit(UPDATER_STATE_EVENT, { status: "bogus" });
    expect(updaterEvents).toEqual([]);

    // Valid payloads are delivered verbatim.
    const validUpdater: DesktopUpdateState = {
      status: "up-to-date",
      currentVersion: "0.1.0",
      availableVersion: null,
      downloadedVersion: null,
      releaseNotes: null,
      releaseDate: null,
      downloadUrl: null,
      inAppUpdateSupported: true,
      packagingKind: "nsis",
      checkedAt: "2026-11-29T00:00:00Z",
      downloadProgress: null,
      message: null,
      errorContext: null,
      errorId: null,
      canRetry: false,
      endpointOverridden: false,
    };
    fake.emit(UPDATER_STATE_EVENT, validUpdater);
    expect(updaterEvents).toEqual([validUpdater]);

    unlisten();
    expect(fake.listenerCount(UPDATER_STATE_EVENT)).toBe(0);
  });
});
