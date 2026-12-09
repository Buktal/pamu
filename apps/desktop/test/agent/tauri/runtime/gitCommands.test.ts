/**
 * Seam unit tests for the Git command shard `createGitCommands(bridge)` of the desktop adapter.
 * Verifies exact `agent_git_*` Rust IPC command names and packed vs expanded payload shapes for
 * commit, branch, and diff commands, plus the runtime event guard on the Git changed channel, all
 * against the injectable in-memory `TauriBridge` without mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import { GIT_CHANGED_EVENT, type GitDiffScope } from "@pamu/contracts";
import { CommandFailure } from "@/agent/errors";
import { createGitCommands } from "@/agent/tauri/runtime/gitCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createGitCommands", () => {
  test("sends exact command names and packed vs expanded argument shapes for commit and branch creation", async () => {
    const fake = createFakeTauriBridge();
    const commands = createGitCommands(fake.bridge);

    await commands.commitGitChanges({
      workspaceId: "ws-1",
      message: "feat: commit",
      includeUnstaged: false,
      paths: ["README.md"],
    });
    await commands.createGitBranch({
      workspaceId: "ws-1",
      branchName: "feat/demo",
    });

    expect(fake.invokes).toEqual([
      {
        command: "agent_git_commit",
        args: {
          request: {
            workspaceId: "ws-1",
            message: "feat: commit",
            includeUnstaged: false,
            paths: ["README.md"],
          },
        },
      },
      {
        command: "agent_git_create_branch",
        args: {
          workspaceId: "ws-1",
          worktreePath: null,
          branchName: "feat/demo",
          startPoint: null,
        },
      },
    ]);
  });

  test("sends exact command names and expanded payloads for diff and worktree-scoped git commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createGitCommands(fake.bridge);
    const scope: GitDiffScope = "staged";

    await commands.getGitDiff({
      workspaceId: "ws-1",
      path: "src/app.ts",
      scope,
    });
    await commands.getGitDiff({
      workspaceId: "ws-1",
      worktreePath: "/wt/a1b2c3d4/pamu",
      path: "src/app.ts",
      scope,
    });
    await commands.watchWorkspaceGit("ws-1", "/wt/a1b2c3d4/pamu");

    expect(fake.invokes).toEqual([
      {
        command: "agent_git_diff",
        args: {
          workspaceId: "ws-1",
          worktreePath: null,
          path: "src/app.ts",
          scope: "staged",
        },
      },
      {
        command: "agent_git_diff",
        args: {
          workspaceId: "ws-1",
          worktreePath: "/wt/a1b2c3d4/pamu",
          path: "src/app.ts",
          scope: "staged",
        },
      },
      {
        command: "agent_git_watch_workspace",
        args: {
          workspaceId: "ws-1",
          worktreePath: "/wt/a1b2c3d4/pamu",
        },
      },
    ]);
  });

  test("guards the Git changed channel, dropping malformed payloads and forwarding valid ones", async () => {
    const fake = createFakeTauriBridge();
    const commands = createGitCommands(fake.bridge);

    const gitEvents: unknown[] = [];
    const unlistenGit = await commands.onGitChanged((ev) => gitEvents.push(ev));
    expect(fake.listenerCount(GIT_CHANGED_EVENT)).toBe(1);

    // Malformed payloads are ignored safely without invoking callbacks.
    fake.emit(GIT_CHANGED_EVENT, { workspaceId: "ws-1", revision: "bad" });
    fake.emit(GIT_CHANGED_EVENT, {
      workspaceId: "ws-1",
      worktreePath: 123,
      executionRootKey: "/repo/pamu",
      repoRoot: "/repo/pamu",
      currentBranch: "main",
      detachedHead: false,
      revision: 1,
    });
    expect(gitEvents).toEqual([]);

    // Valid payloads matching Rust contracts are forwarded verbatim (main and worktree execution roots).
    const validGit = {
      workspaceId: "ws-1",
      worktreePath: null,
      executionRootKey: "/repo/pamu",
      repoRoot: "/repo/pamu",
      currentBranch: "main",
      detachedHead: false,
      revision: 3,
    };
    const validWorktreeGit = {
      workspaceId: "ws-1",
      worktreePath: "/wt/a1b2c3d4/pamu",
      executionRootKey: "/wt/a1b2c3d4/pamu",
      repoRoot: "/wt/a1b2c3d4/pamu",
      currentBranch: "pamu/a1b2c3d4",
      detachedHead: false,
      revision: 4,
    };
    fake.emit(GIT_CHANGED_EVENT, validGit);
    fake.emit(GIT_CHANGED_EVENT, validWorktreeGit);
    expect(gitEvents).toEqual([validGit, validWorktreeGit]);

    unlistenGit();
    expect(fake.listenerCount(GIT_CHANGED_EVENT)).toBe(0);
  });

  test("sends exact command names, payload shapes, and error decoding for controlled remote push commands", async () => {
    const fake = createFakeTauriBridge({
      handlers: {
        git_cancel_push: () => true,
        git_push_branch: (args) => {
          const req = (args as { request: { confirmDefaultBranch?: boolean } })
            .request;
          if (!req.confirmDefaultBranch) {
            throw {
              code: "git_push_default_branch_confirmation_required",
              errorId: "err-push-1",
              message:
                "Explicit confirmation is required before pushing to the default branch",
            };
          }
          return { ok: true };
        },
      },
    });
    const commands = createGitCommands(fake.bridge);

    await commands.previewGitPush({
      workspaceId: "ws-1",
      worktreePath: "/wt/a1b2/pamu",
      remoteOverride: "upstream",
    });
    const cancelled = await commands.cancelGitPush("op-push-42");
    expect(cancelled).toBe(true);

    const err = await commands
      .pushGitBranch({
        workspaceId: "ws-1",
        worktreePath: null,
        operationId: "op-push-99",
        expectedBranch: "main",
        remoteName: "origin",
        setUpstream: false,
        confirmDefaultBranch: false,
      })
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(CommandFailure);
    expect((err as CommandFailure).code).toBe(
      "git_push_default_branch_confirmation_required",
    );
    expect((err as CommandFailure).errorId).toBe("err-push-1");

    expect(fake.invokes).toEqual([
      {
        command: "git_preview_push",
        args: {
          request: {
            workspaceId: "ws-1",
            worktreePath: "/wt/a1b2/pamu",
            remoteOverride: "upstream",
          },
        },
      },
      {
        command: "git_cancel_push",
        args: {
          operationId: "op-push-42",
        },
      },
      {
        command: "git_push_branch",
        args: {
          request: {
            workspaceId: "ws-1",
            worktreePath: null,
            operationId: "op-push-99",
            expectedBranch: "main",
            remoteName: "origin",
            setUpstream: false,
            confirmDefaultBranch: false,
          },
        },
      },
    ]);
  });
});
