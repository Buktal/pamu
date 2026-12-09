/**
 * Seam unit tests for the pull-request command shard `createPullRequestCommands(bridge)`
 * of the desktop adapter. Verifies exact `pr_*` Rust IPC command names, payload shapes,
 * and structured `CommandFailure` decoding for pull-request failure codes against `FakeTauriBridge`.
 */
import { describe, expect, test } from "bun:test";
import { CommandFailure } from "@/agent/errors";
import { createPullRequestCommands } from "@/agent/tauri/runtime/pullRequestCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createPullRequestCommands", () => {
  test("sends exact command names and payload shapes for all 5 pull-request commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createPullRequestCommands(fake.bridge);

    await commands.getBranchPullRequestStatus({
      workspaceId: "ws-1",
      worktreePath: "/wt/a1b2/pamu",
      threadId: "thread-1",
      forceRefresh: true,
    });
    await commands.preparePullRequest({
      workspaceId: "ws-1",
      worktreePath: null,
      threadId: "thread-1",
    });
    await commands.createPullRequest({
      workspaceId: "ws-1",
      worktreePath: "/wt/a1b2/pamu",
      threadId: "thread-1",
      baseBranch: "main",
      title: "feat: remote delivery",
      body: "Summary",
      draft: true,
    });
    await commands.listThreadPullRequests("thread-1");
    await commands.listPullRequestLinkedThreads({
      workspaceId: "ws-1",
      host: "github.com",
      repositoryKey: "Buktal/pamu",
      prNumber: 42,
    });

    expect(fake.invokes).toEqual([
      {
        command: "pr_get_branch_status",
        args: {
          request: {
            workspaceId: "ws-1",
            worktreePath: "/wt/a1b2/pamu",
            threadId: "thread-1",
            forceRefresh: true,
          },
        },
      },
      {
        command: "pr_prepare_create",
        args: {
          request: {
            workspaceId: "ws-1",
            worktreePath: null,
            threadId: "thread-1",
          },
        },
      },
      {
        command: "pr_create",
        args: {
          request: {
            workspaceId: "ws-1",
            worktreePath: "/wt/a1b2/pamu",
            threadId: "thread-1",
            baseBranch: "main",
            title: "feat: remote delivery",
            body: "Summary",
            draft: true,
          },
        },
      },
      {
        command: "pr_list_thread_links",
        args: {
          threadId: "thread-1",
        },
      },
      {
        command: "pr_list_linked_threads",
        args: {
          request: {
            workspaceId: "ws-1",
            host: "github.com",
            repositoryKey: "Buktal/pamu",
            prNumber: 42,
          },
        },
      },
    ]);
  });

  test("decodes structured pull-request CommandFailureEnvelope rejections cleanly", async () => {
    const fake = createFakeTauriBridge({
      handlers: {
        pr_create: () => {
          throw {
            code: "thread_pull_request_limit_reached",
            errorId: "err-pr-1",
            message:
              "Thread has reached the limit of 16 open linked pull requests",
          };
        },
        pr_prepare_create: () => {
          throw {
            code: "pull_request_gh_unauthenticated",
            errorId: "err-pr-2",
            message: "GitHub CLI (gh) is not authenticated for this host",
          };
        },
      },
    });
    const commands = createPullRequestCommands(fake.bridge);

    const limitErr = await commands
      .createPullRequest({
        workspaceId: "ws-1",
        baseBranch: "main",
        title: "feat: overflow",
        body: "",
        draft: false,
      })
      .catch((error: unknown) => error);
    expect(limitErr).toBeInstanceOf(CommandFailure);
    expect((limitErr as CommandFailure).code).toBe(
      "thread_pull_request_limit_reached",
    );
    expect((limitErr as CommandFailure).errorId).toBe("err-pr-1");

    const authErr = await commands
      .preparePullRequest({ workspaceId: "ws-1" })
      .catch((error: unknown) => error);
    expect(authErr).toBeInstanceOf(CommandFailure);
    expect((authErr as CommandFailure).code).toBe(
      "pull_request_gh_unauthenticated",
    );
    expect((authErr as CommandFailure).errorId).toBe("err-pr-2");
  });
});
