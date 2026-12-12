/**
 * Seam unit tests for the desktop host command shard composer `createShellCommands(bridge)` of the desktop adapter.
 * Verifies that every per-responsibility shard is composed into one `ShellTransport` over one bridge and
 * that JSON-string envelopes, Error instances, and non-envelope rejections raised in different shards
 * are decoded once into structured `CommandFailure` errors, all against the injectable in-memory
 * `TauriBridge` without mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import { MENU_ACTION_EVENT } from "@pamu/contracts";
import { CommandFailure } from "@/agent/errors";
import { createShellCommands } from "@/agent/tauri/host";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createShellCommands", () => {
  test("composes every desktop host command shard into one ShellTransport over one bridge", async () => {
    const fake = createFakeTauriBridge();
    const adapter = createShellCommands(fake.bridge);

    await adapter.getDesktopSettings();
    await adapter.cancelAntigravityLogin("antigravity");
    await adapter.getMarketplaceCommandGuidance({
      agentId: "claude",
      action: "install",
    });
    await adapter.getUpdateState();
    await adapter.pickAttachments();
    await adapter.subscribeMenuActions(() => {});
    await adapter.getHostInfo();
    await adapter.getStartupRecovery();

    expect(fake.invokes.map((entry) => entry.command)).toEqual([
      "shell_get_settings",
      "antigravity_cancel_login",
      "marketplace_get_command_guidance",
      "shell_get_update_state",
      "shell_pick_attachments",
      "shell_host_info",
      "shell_startup_recovery",
    ]);
    expect(fake.listenerCount(MENU_ACTION_EVENT)).toBe(1);
  });

  test("decodes JSON-string envelopes, Error instances, and non-envelope rejections once into CommandFailure", async () => {
    const fake = createFakeTauriBridge({
      handlers: {
        shell_update_settings: () => {
          throw JSON.stringify({
            code: "settings_io_error",
            errorId: "err-settings-9",
            message: "Unable to write settings.json",
          });
        },
        shell_export_diagnostic_bundle: () => {
          throw new Error("disk full");
        },
        shell_open_log_dir: () => {
          throw 42;
        },
      },
    });
    const adapter = createShellCommands(fake.bridge);

    const settingsErr = await adapter
      .updateDesktopSettings({ theme: "light" })
      .catch((error: unknown) => error);
    expect(settingsErr).toBeInstanceOf(CommandFailure);
    expect(settingsErr).toMatchObject({
      code: "settings_io_error",
      errorId: "err-settings-9",
      message: "Unable to write settings.json",
    });

    const exportErr = await adapter
      .exportDiagnosticBundle()
      .catch((error: unknown) => error);
    expect(exportErr).toBeInstanceOf(CommandFailure);
    expect(exportErr).toMatchObject({
      code: "unknown_failure",
      errorId: null,
      message: "disk full",
    });

    const logDirErr = await adapter
      .openLocalLogDir()
      .catch((error: unknown) => error);
    expect(logDirErr).toBeInstanceOf(CommandFailure);
    expect(logDirErr).toMatchObject({
      code: "unknown_failure",
      errorId: null,
      message: "",
    });
  });
});
