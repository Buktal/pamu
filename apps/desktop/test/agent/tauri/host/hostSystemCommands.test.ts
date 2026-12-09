/**
 * Seam unit tests for the host system command shard `createHostSystemCommands(bridge)` of the desktop adapter.
 * Verifies exact IPC command names and payload shapes for host information, the OS hand-off of
 * documentation links, external URLs, workspace paths, and the log directory, and the diagnostic
 * bundle preview and export, all against the injectable in-memory `TauriBridge` without mocking
 * global modules.
 */
import { describe, expect, test } from "bun:test";
import { createHostSystemCommands } from "@/agent/tauri/host/hostSystemCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createHostSystemCommands", () => {
  test("sends the exact command name and payload shape for opening a workspace path", async () => {
    const fake = createFakeTauriBridge();
    const commands = createHostSystemCommands(fake.bridge);

    await commands.openWorkspacePath({
      workspaceId: "ws-1",
      relativePath: "README.md",
    });
    await commands.openWorkspacePath({
      workspaceId: "ws-1",
      worktreePath: "/wt/a1b2c3d4/pamu",
      relativePath: "README.md",
    });

    expect(fake.invokes).toEqual([
      {
        command: "shell_open_workspace_path",
        args: {
          workspaceId: "ws-1",
          worktreePath: null,
          relativePath: "README.md",
        },
      },
      {
        command: "shell_open_workspace_path",
        args: {
          workspaceId: "ws-1",
          worktreePath: "/wt/a1b2c3d4/pamu",
          relativePath: "README.md",
        },
      },
    ]);
  });

  test("sends the exact host command names for links, workspace reveal, host info, log directory, and diagnostic bundle commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createHostSystemCommands(fake.bridge);

    await commands.openProviderDocs("claude");
    await commands.openExternalUrl("https://github.com/Buktal/pamu");
    await commands.revealWorkspacePath({
      workspaceId: "ws-1",
      relativePath: "README.md",
    });
    await commands.revealWorkspacePath({
      workspaceId: "ws-1",
      worktreePath: "/wt/a1b2c3d4/pamu",
      relativePath: "README.md",
    });
    await commands.getHostInfo();
    await commands.openLocalLogDir();
    await commands.previewDiagnosticBundle();
    await commands.exportDiagnosticBundle();

    expect(fake.invokes).toEqual([
      { command: "shell_open_provider_docs", args: { providerId: "claude" } },
      {
        command: "shell_open_external_url",
        args: { url: "https://github.com/Buktal/pamu" },
      },
      {
        command: "shell_reveal_workspace_path",
        args: {
          workspaceId: "ws-1",
          worktreePath: null,
          relativePath: "README.md",
        },
      },
      {
        command: "shell_reveal_workspace_path",
        args: {
          workspaceId: "ws-1",
          worktreePath: "/wt/a1b2c3d4/pamu",
          relativePath: "README.md",
        },
      },
      { command: "shell_host_info", args: undefined },
      { command: "shell_open_log_dir", args: undefined },
      { command: "shell_preview_diagnostic_bundle", args: undefined },
      { command: "shell_export_diagnostic_bundle", args: undefined },
    ]);
  });
});
