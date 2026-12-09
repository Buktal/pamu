/**
 * Seam unit tests for the installer command shard `createInstallerCommands(bridge)` of the desktop adapter.
 * Verifies exact IPC command names and payload shapes (including the `instanceId` null default) for
 * the install plan, install, upgrade, cancel, and status commands, plus the runtime event guard on
 * the provider install progress channel, all against the injectable in-memory `TauriBridge` without
 * mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import {
  PROVIDER_INSTALL_PROGRESS_EVENT,
  type ProviderInstallProgressEvent,
} from "@pamu/contracts";
import { createInstallerCommands } from "@/agent/tauri/host/installerCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createInstallerCommands", () => {
  test("sends exact command names and expanded payloads for install start and plan inspection", async () => {
    const fake = createFakeTauriBridge();
    const commands = createInstallerCommands(fake.bridge);

    await commands.startProviderInstall({ driver: "claude" });
    await commands.inspectProviderInstallPlan({
      driver: "codex",
      instanceId: "codex-work",
    });
    await commands.startProviderUpgrade({ driver: "claude" });
    await commands.cancelProviderInstall("task-1");
    await commands.getProviderInstallStatus();

    expect(fake.invokes).toEqual([
      {
        command: "start_provider_install",
        args: { driver: "claude", instanceId: null },
      },
      {
        command: "inspect_provider_install_plan",
        args: { driver: "codex", instanceId: "codex-work" },
      },
      {
        command: "start_provider_upgrade",
        args: { driver: "claude", instanceId: null },
      },
      { command: "cancel_provider_install", args: { taskId: "task-1" } },
      { command: "get_provider_install_status", args: undefined },
    ]);
  });

  test("guards the provider install progress channel, dropping malformed payloads and forwarding valid ones", async () => {
    const fake = createFakeTauriBridge();
    const commands = createInstallerCommands(fake.bridge);

    const installEvents: ProviderInstallProgressEvent[] = [];
    const unlisten = await commands.subscribeProviderInstallProgress((ev) =>
      installEvents.push(ev),
    );

    // Malformed payloads are ignored safely without invoking callbacks.
    fake.emit(PROVIDER_INSTALL_PROGRESS_EVENT, {
      taskId: "t1",
      stage: "bogus",
    });
    expect(installEvents).toEqual([]);

    // Valid payloads are delivered verbatim.
    const validInstall: ProviderInstallProgressEvent = {
      taskId: "task-1",
      driver: "claude",
      instanceId: "claude",
      action: "install",
      stage: "running",
      message: "Installing",
      error: null,
      manualFallback: null,
      refreshedStatus: null,
      timestampMs: 1_700_000_000_000,
    };
    fake.emit(PROVIDER_INSTALL_PROGRESS_EVENT, validInstall);
    expect(installEvents).toEqual([validInstall]);

    unlisten();
    expect(fake.listenerCount(PROVIDER_INSTALL_PROGRESS_EVENT)).toBe(0);
  });
});
