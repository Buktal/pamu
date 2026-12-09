/**
 * Seam unit tests for the dialog command shard `createDialogCommands(bridge)` of the desktop adapter.
 * Verifies exact IPC command names and argument-less payload shapes for the executable, workspace
 * directory, and attachment picker dialogs against the injectable in-memory `TauriBridge` without
 * mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import { createDialogCommands } from "@/agent/tauri/host/dialogCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createDialogCommands", () => {
  test("sends the exact host command names for the picker dialogs", async () => {
    const fake = createFakeTauriBridge();
    const commands = createDialogCommands(fake.bridge);

    await commands.pickProviderExecutable();
    await commands.pickWorkspaceDirectory();
    await commands.pickAttachments();

    expect(fake.invokes).toEqual([
      { command: "shell_pick_provider_executable", args: undefined },
      { command: "shell_pick_workspace_directory", args: undefined },
      { command: "shell_pick_attachments", args: undefined },
    ]);
  });
});
