/**
 * Seam unit tests for the settings command shard `createSettingsCommands(bridge)` of the desktop adapter.
 * Verifies exact IPC command names and payload shapes for desktop settings, the terminal shell
 * preference, and provider instance CRUD against the injectable in-memory `TauriBridge` without
 * mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import type { ProviderDriverConfig } from "@pamu/contracts";
import { createSettingsCommands } from "@/agent/tauri/host/settingsCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createSettingsCommands", () => {
  test("sends the exact command and payload shape for the settings patch update", async () => {
    const fake = createFakeTauriBridge();
    const commands = createSettingsCommands(fake.bridge);

    await commands.updateDesktopSettings({
      theme: "dark",
      autoCheckUpdates: false,
      worktreesDirectory: "/data/worktrees",
    });

    expect(fake.invokes).toEqual([
      {
        command: "shell_update_settings",
        args: {
          patch: {
            theme: "dark",
            autoCheckUpdates: false,
            worktreesDirectory: "/data/worktrees",
          },
        },
      },
    ]);
  });

  test("sends the exact host command names for settings, terminal shell, worktrees directory, and provider instance commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createSettingsCommands(fake.bridge);
    const claudeConfig: ProviderDriverConfig = {
      driver: "claude",
      binaryPath: null,
      homePath: null,
      customModels: [],
    };

    await commands.getDesktopSettings();
    await commands.getTerminalShellInfo();
    await commands.pickTerminalShell();
    await commands.getWorktreesDirectoryInfo();
    await commands.pickWorktreesDirectory();
    await commands.listProviderInstances();
    await commands.createProviderInstance({
      driver: "claude",
      displayName: "Claude Code",
      enabled: true,
      environment: [],
      config: claudeConfig,
    });
    await commands.updateProviderInstance({
      id: "claude",
      displayName: "Renamed",
    });
    await commands.deleteProviderInstance("claude");
    await commands.setDefaultProviderInstance(null);

    expect(fake.invokes).toEqual([
      { command: "shell_get_settings", args: undefined },
      { command: "shell_get_terminal_shell_info", args: undefined },
      { command: "shell_pick_terminal_shell", args: undefined },
      { command: "shell_get_worktrees_directory_info", args: undefined },
      { command: "shell_pick_worktrees_directory", args: undefined },
      { command: "shell_list_provider_instances", args: undefined },
      {
        command: "shell_create_provider_instance",
        args: {
          input: {
            driver: "claude",
            displayName: "Claude Code",
            enabled: true,
            environment: [],
            config: claudeConfig,
          },
        },
      },
      {
        command: "shell_update_provider_instance",
        args: { input: { id: "claude", displayName: "Renamed" } },
      },
      {
        command: "shell_delete_provider_instance",
        args: { instanceId: "claude" },
      },
      {
        command: "shell_set_default_provider_instance",
        args: { instanceId: null },
      },
    ]);
  });
});
