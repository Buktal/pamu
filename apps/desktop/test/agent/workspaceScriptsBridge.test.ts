/**
 * In-memory desktop bridge coverage for workspace scripts, local script overrides,
 * repo script trust preferences, and worktree archive command wrappers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  TerminalSessionInfo,
  Workspace,
  WorkspaceScriptStartResult,
  WorkspaceScriptsSnapshot,
  WorktreeSetupStartResult,
} from "@pamu/contracts";
import {
  installFakeTauriBridge,
  resetTauriBridge,
} from "#test/support/fakeTauriBridge";
import { resetTestTransports } from "#test/support/transportHarness";
import {
  listWorkspaceScripts,
  saveWorkspaceLocalScripts,
  setWorkspaceTrustedRepoScripts,
  startWorkspaceScript,
  startWorktreeArchive,
} from "@/agent/client";

afterEach(() => {
  resetTauriBridge();
  resetTestTransports();
});

const SAMPLE_TERMINAL: TerminalSessionInfo = {
  terminalId: "term-1",
  workspaceId: "ws-1",
  worktreePath: null,
  executionRootKey: "/repo",
  cwd: "/repo",
  shell: "/bin/sh",
  label: "Dev Server",
  scriptId: "dev",
  status: "running",
  pid: 4242,
  exitCode: null,
  exitSignal: null,
  cols: 120,
  rows: 32,
  error: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

describe("Workspace scripts desktop bridge wrappers", () => {
  test("covers list, start, local save, repo trust, and worktree archive commands", async () => {
    const devScript = {
      id: "dev",
      name: "Dev Server",
      command: "bun run dev",
      cwd: null,
      runMode: "nonconcurrent" as const,
      source: "repo" as const,
    };
    const snapshot: WorkspaceScriptsSnapshot = {
      workspaceId: "ws-1",
      worktreePath: null,
      scripts: [devScript],
      archiveCommand: "rm -rf .cache",
      diagnostic: null,
      trustedRepoScripts: false,
    };
    const startResult: WorkspaceScriptStartResult = {
      terminal: SAMPLE_TERMINAL,
      script: devScript,
      stoppedTerminalIds: [],
    };
    const archiveResult: WorktreeSetupStartResult = {
      terminal: {
        ...SAMPLE_TERMINAL,
        terminalId: "term-archive",
        label: "Worktree Archive",
        scriptId: null,
      },
      command: "rm -rf .cache",
    };

    const fake = installFakeTauriBridge({
      handlers: {
        agent_list_workspace_scripts: () => snapshot,
        agent_start_workspace_script: () => startResult,
        agent_start_worktree_archive: () => archiveResult,
        agent_save_workspace_local_scripts: () =>
          ({ id: "ws-1", localScripts: [] }) as unknown as Workspace,
        agent_set_workspace_trusted_repo_scripts: () =>
          ({ id: "ws-1", trustedRepoScripts: true }) as unknown as Workspace,
      },
    });

    expect(
      await listWorkspaceScripts({ workspaceId: "ws-1", worktreePath: null }),
    ).toEqual(snapshot);
    expect(
      await startWorkspaceScript({
        workspaceId: "ws-1",
        worktreePath: null,
        scriptId: "dev",
        cols: 120,
        rows: 32,
      }),
    ).toEqual(startResult);
    expect(
      await startWorktreeArchive({
        workspaceId: "ws-1",
        worktreePath: "/wt/1",
        label: "Worktree Archive",
        cols: 120,
        rows: 32,
      }),
    ).toEqual(archiveResult);
    await saveWorkspaceLocalScripts({
      workspaceId: "ws-1",
      scripts: [
        {
          id: "local-dev",
          name: "Local Dev",
          command: "bun dev",
          cwd: null,
          runMode: "nonconcurrent",
        },
      ],
    });
    await setWorkspaceTrustedRepoScripts({
      workspaceId: "ws-1",
      trusted: true,
    });

    expect(fake.invokes.map((entry) => entry.command)).toEqual([
      "agent_list_workspace_scripts",
      "agent_start_workspace_script",
      "agent_start_worktree_archive",
      "agent_save_workspace_local_scripts",
      "agent_set_workspace_trusted_repo_scripts",
    ]);
  });
});
