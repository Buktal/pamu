/**
 * Seam unit tests for the workspace file command shard `createWorkspaceFileCommands(bridge)` of the desktop adapter.
 * Verifies exact `agent_*` Rust IPC command names and packed vs expanded payload shapes for the workspace
 * registry, file search, directory browsing, and CAS write, plus the runtime event guard on the
 * workspace directories channel, all against the injectable in-memory `TauriBridge` without mocking
 * global modules.
 */
import { describe, expect, test } from "bun:test";
import { WORKSPACE_DIRS_CHANGED_EVENT } from "@pamu/contracts";
import { createWorkspaceFileCommands } from "@/agent/tauri/runtime/workspaceFileCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createWorkspaceFileCommands", () => {
  test("sends exact command names and packed vs expanded argument shapes for workspace file watch, write, search, and directory commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createWorkspaceFileCommands(fake.bridge);

    await commands.watchWorkspaceDirectories({
      workspaceId: "ws-1",
      relativeDirs: ["", "src/ui"],
    });
    await commands.writeWorkspaceFile({
      workspaceId: "ws-1",
      relativePath: "README.md",
      content: "# Pamu\n",
      expectedRevision: "rev-1",
      hasUtf8Bom: false,
      lineEnding: "lf",
      force: false,
      allowCreateIfMissing: false,
    });
    await commands.searchWorkspaceFiles({
      workspaceId: "ws-1",
      query: "app",
    });
    await commands.validateWorkspaceReferences({
      workspaceId: "ws-1",
      worktreePath: "/wt/a1b2c3d4/pamu",
      references: [
        { relativePath: "src/app.ts", label: "app.ts", kind: "file" },
      ],
    });
    await commands.listWorkspaceDirectory({ workspaceId: "ws-1" });
    await commands.listWorkspaceDirectory({
      workspaceId: "ws-1",
      worktreePath: "/wt/a1b2c3d4/pamu",
      relativeDir: "src",
    });

    expect(fake.invokes).toEqual([
      {
        command: "agent_watch_workspace_directories",
        args: {
          workspaceId: "ws-1",
          worktreePath: null,
          relativeDirs: ["", "src/ui"],
        },
      },
      {
        command: "agent_write_workspace_file",
        args: {
          request: {
            workspaceId: "ws-1",
            relativePath: "README.md",
            content: "# Pamu\n",
            expectedRevision: "rev-1",
            hasUtf8Bom: false,
            lineEnding: "lf",
            force: false,
            allowCreateIfMissing: false,
          },
        },
      },
      {
        command: "agent_search_workspace_files",
        args: {
          workspaceId: "ws-1",
          worktreePath: null,
          query: "app",
          forceRescan: false,
          limit: null,
        },
      },
      {
        command: "agent_validate_workspace_references",
        args: {
          workspaceId: "ws-1",
          worktreePath: "/wt/a1b2c3d4/pamu",
          references: [
            { relativePath: "src/app.ts", label: "app.ts", kind: "file" },
          ],
        },
      },
      {
        command: "agent_list_workspace_directory",
        args: { workspaceId: "ws-1", worktreePath: null, relativeDir: null },
      },
      {
        command: "agent_list_workspace_directory",
        args: {
          workspaceId: "ws-1",
          worktreePath: "/wt/a1b2c3d4/pamu",
          relativeDir: "src",
        },
      },
    ]);
  });

  test("guards the workspace directories channel, dropping malformed payloads and forwarding valid ones", async () => {
    const fake = createFakeTauriBridge();
    const commands = createWorkspaceFileCommands(fake.bridge);

    const workspaceEvents: unknown[] = [];
    const unlistenWorkspace = await commands.onWorkspaceDirectoriesChanged(
      (ev) => workspaceEvents.push(ev),
    );
    expect(fake.listenerCount(WORKSPACE_DIRS_CHANGED_EVENT)).toBe(1);

    // Malformed payloads are ignored safely without invoking callbacks.
    fake.emit(WORKSPACE_DIRS_CHANGED_EVENT, {
      workspaceId: "ws-1",
      relativeDirs: [42],
    });
    fake.emit(WORKSPACE_DIRS_CHANGED_EVENT, {
      workspaceId: "ws-1",
      worktreePath: null,
      relativeDirs: ["src"],
    });
    expect(workspaceEvents).toEqual([]);

    // Valid payloads matching Rust contracts are forwarded verbatim (main and worktree execution roots).
    const validWorkspace = {
      workspaceId: "ws-1",
      worktreePath: null,
      executionRootKey: "/repo/pamu",
      relativeDirs: ["src"],
    };
    const validWorktreeWorkspace = {
      workspaceId: "ws-1",
      worktreePath: "/wt/a1b2c3d4/pamu",
      executionRootKey: "/wt/a1b2c3d4/pamu",
      relativeDirs: ["src"],
    };
    fake.emit(WORKSPACE_DIRS_CHANGED_EVENT, validWorkspace);
    fake.emit(WORKSPACE_DIRS_CHANGED_EVENT, validWorktreeWorkspace);
    expect(workspaceEvents).toEqual([validWorkspace, validWorktreeWorkspace]);

    unlistenWorkspace();
    expect(fake.listenerCount(WORKSPACE_DIRS_CHANGED_EVENT)).toBe(0);
  });
});
