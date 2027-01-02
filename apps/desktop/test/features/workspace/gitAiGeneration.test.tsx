/**
 * Store and static-markup tests for AI Commit Message generation, AI Pull Request draft generation,
 * cancellation on close/cancel, failure draft preservation, and Git conflict Send-to-Agent buttons.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  GitStatusSnapshot,
  PreparePullRequestResult,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  installFakeTauriBridge,
  resetTauriBridge,
} from "#test/support/fakeTauriBridge";
import { resetTestTransports } from "#test/support/transportHarness";
import { Dialog } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createWorkspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import { GitCommitDialogBody } from "@/features/workspace/git-workflow/GitCommitDialog";
import { createGitWorkflowStore } from "@/features/workspace/git-workflow/gitWorkflowStore";
import { GitPullRequestDialogBody } from "@/features/workspace/pull-requests/GitPullRequestDialog";
import { createPullRequestStore } from "@/features/workspace/pull-requests/pullRequestStore";
import { WorktreeMergeBackPanel } from "@/features/workspace/worktree-manage/WorktreeMergeBackPanel";
import i18n from "@/i18n";

afterEach(() => {
  resetTauriBridge();
  resetTestTransports();
});

function renderWrapped(element: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>
        <Dialog open>{element}</Dialog>
      </TooltipProvider>
    </I18nextProvider>,
  );
}

describe("AI commit & PR draft generation + conflict handoff UI", () => {
  test("gitWorkflowStore generates commit message, preserves draft on error, and cancels on close", async () => {
    const gitStore = createWorkspaceGitStore();
    const workflow = createGitWorkflowStore(gitStore);
    workflow.getState().syncWorkspaceGitSnapshot({
      workspaceId: "ws-1",
      worktreePath: null,
      revision: 1,
      currentBranch: "feat/ai",
    });

    const fake = installFakeTauriBridge({
      handlers: {
        agent_git_generate_commit_message: () => ({
          message: "feat(git): add AI commit message generator",
        }),
        agent_cancel_text_generation: () => undefined,
      },
    });

    const ok = await workflow.getState().generateCommitMessage();
    expect(ok).toBe(true);
    expect(workflow.getState().commitMessageDraft).toBe(
      "feat(git): add AI commit message generator",
    );
    expect(workflow.getState().commitGenerationError).toBeNull();
    expect(fake.invokes[0]?.command).toBe("agent_git_generate_commit_message");

    // On failure, existing user draft must be preserved intact.
    resetTauriBridge();
    installFakeTauriBridge({
      handlers: {
        agent_git_generate_commit_message: () => {
          throw {
            code: "git_command_failed",
            errorId: "err-gen-1",
            detail: "provider timeout",
          };
        },
      },
    });
    workflow.getState().setCommitMessage("chore: keep my draft");
    const failed = await workflow.getState().generateCommitMessage();
    expect(failed).toBe(false);
    expect(workflow.getState().commitMessageDraft).toBe("chore: keep my draft");
    expect(workflow.getState().commitGenerationError).toBeTruthy();

    // Closing the dialog while generation is in flight cancels the request on the host.
    resetTauriBridge();
    let resolvePending = (_v: { message: string }) => {};
    const cancelFake = installFakeTauriBridge({
      handlers: {
        agent_git_generate_commit_message: () =>
          new Promise<{ message: string }>((resolve) => {
            resolvePending = resolve;
          }),
        agent_cancel_text_generation: () => undefined,
      },
    });
    workflow.getState().openCommitDialog();
    const pendingPromise = workflow.getState().generateCommitMessage();
    const reqId = workflow.getState().commitGenerationRequestId;
    expect(reqId).toBeTruthy();
    workflow.getState().closeCommitDialog();
    expect(workflow.getState().commitGeneratingMessage).toBe(false);
    expect(
      cancelFake.invokes.some(
        (i) =>
          i.command === "agent_cancel_text_generation" &&
          (i.args as { requestId?: string })?.requestId === reqId,
      ),
    ).toBe(true);
    resolvePending({ message: "stale result" });
    await pendingPromise;
    expect(workflow.getState().commitMessageDraft).toBe("chore: keep my draft");

    // Toggling amend or includeUnstaged mid-generation cancels stale request.
    resetTauriBridge();
    let resolveScopePending = (_v: { message: string }) => {};
    const scopeFake = installFakeTauriBridge({
      handlers: {
        agent_git_generate_commit_message: () =>
          new Promise<{ message: string }>((resolve) => {
            resolveScopePending = resolve;
          }),
        agent_cancel_text_generation: () => undefined,
      },
    });
    const scopeGen = workflow.getState().generateCommitMessage();
    const scopeReqId = workflow.getState().commitGenerationRequestId;
    workflow.getState().setCommitIncludeUnstaged(false);
    expect(workflow.getState().commitGeneratingMessage).toBe(false);
    expect(
      scopeFake.invokes.some(
        (i) =>
          i.command === "agent_cancel_text_generation" &&
          (i.args as { requestId?: string })?.requestId === scopeReqId,
      ),
    ).toBe(true);
    resolveScopePending({ message: "stale scope result" });
    await scopeGen;
    expect(workflow.getState().commitMessageDraft).toBe("chore: keep my draft");
  });

  test("pullRequestStore generates PR draft, preserves existing title/body on error, and cancels on close", async () => {
    const store = createPullRequestStore();
    store.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: "ws-1::main",
      branchName: "feat/pr-ai",
      threadId: "t-1",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    store.setState({ dialogOpen: true, baseBranch: "main" });

    installFakeTauriBridge({
      handlers: {
        agent_pr_generate_draft: () => ({
          title: "feat: add PR draft AI generation",
          body: "## Summary\n- Generates PR title and body",
        }),
        agent_cancel_text_generation: () => undefined,
      },
    });

    const ok = await store.getState().generatePullRequestDraft();
    expect(ok).toBe(true);
    expect(store.getState().title).toBe("feat: add PR draft AI generation");
    expect(store.getState().body).toContain("Generates PR title and body");

    // Preserve draft on generation failure.
    resetTauriBridge();
    installFakeTauriBridge({
      handlers: {
        agent_pr_generate_draft: () => {
          throw {
            code: "pull_request_command_failed",
            errorId: "err-pr-1",
            detail: "no diff",
          };
        },
      },
    });
    store.getState().setTitle("Keep title");
    store.getState().setBody("Keep body");
    const failed = await store.getState().generatePullRequestDraft();
    expect(failed).toBe(false);
    expect(store.getState().title).toBe("Keep title");
    expect(store.getState().body).toBe("Keep body");
    expect(store.getState().generationError).toBeTruthy();

    // Closing PR dialog auto-cancels in-flight draft generation.
    resetTauriBridge();
    let resolvePr = (_v: { title: string; body: string }) => {};
    const cancelFake = installFakeTauriBridge({
      handlers: {
        agent_pr_generate_draft: () =>
          new Promise<{ title: string; body: string }>((resolve) => {
            resolvePr = resolve;
          }),
        agent_cancel_text_generation: () => undefined,
      },
    });
    const inFlight = store.getState().generatePullRequestDraft();
    const reqId = store.getState().generationRequestId;
    expect(reqId).toBeTruthy();
    store.getState().closePullRequestDialog();
    expect(
      cancelFake.invokes.some(
        (i) =>
          i.command === "agent_cancel_text_generation" &&
          (i.args as { requestId?: string })?.requestId === reqId,
      ),
    ).toBe(true);
    resolvePr({ title: "stale", body: "stale" });
    await inFlight;

    // Changing baseBranch mid-generation cancels the stale request.
    resetTauriBridge();
    let resolveBasePending = (_v: { title: string; body: string }) => {};
    const baseFake = installFakeTauriBridge({
      handlers: {
        agent_pr_generate_draft: () =>
          new Promise<{ title: string; body: string }>((resolve) => {
            resolveBasePending = resolve;
          }),
        agent_cancel_text_generation: () => undefined,
      },
    });
    store.setState({ dialogOpen: true, baseBranch: "main" });
    const baseGen = store.getState().generatePullRequestDraft();
    const baseReqId = store.getState().generationRequestId;
    store.getState().setBaseBranch("develop");
    expect(store.getState().generatingDraft).toBe(false);
    expect(
      baseFake.invokes.some(
        (i) =>
          i.command === "agent_cancel_text_generation" &&
          (i.args as { requestId?: string })?.requestId === baseReqId,
      ),
    ).toBe(true);
    resolveBasePending({ title: "stale", body: "stale" });
    await baseGen;
  });

  test("suppresses text_generation_cancelled errors without setting error state", async () => {
    const gitStore = createWorkspaceGitStore();
    const workflow = createGitWorkflowStore(gitStore);
    workflow.getState().syncWorkspaceGitSnapshot({
      workspaceId: "ws-1",
      worktreePath: null,
      revision: 1,
      currentBranch: "feat/cancel",
    });
    workflow.getState().setCommitMessage("chore: preserve on cancel");

    installFakeTauriBridge({
      handlers: {
        agent_git_generate_commit_message: () => {
          throw {
            code: "text_generation_cancelled",
            errorId: "err-commit-cancel",
            detail: "cancelled by user",
          };
        },
      },
    });

    const commitResult = await workflow.getState().generateCommitMessage();
    expect(commitResult).toBe(false);
    expect(workflow.getState().commitGeneratingMessage).toBe(false);
    expect(workflow.getState().commitGenerationRequestId).toBeNull();
    expect(workflow.getState().commitGenerationError).toBeNull();
    expect(workflow.getState().commitMessageDraft).toBe(
      "chore: preserve on cancel",
    );

    resetTauriBridge();
    const prStore = createPullRequestStore();
    prStore.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: "ws-1::main",
      branchName: "feat/cancel",
      threadId: "t-1",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    prStore.setState({
      dialogOpen: true,
      baseBranch: "main",
      title: "Existing title",
      body: "Existing body",
    });

    installFakeTauriBridge({
      handlers: {
        agent_pr_generate_draft: () => {
          throw {
            code: "text_generation_cancelled",
            errorId: "err-pr-cancel",
            detail: "cancelled by user",
          };
        },
      },
    });

    const prResult = await prStore.getState().generatePullRequestDraft();
    expect(prResult).toBe(false);
    expect(prStore.getState().generatingDraft).toBe(false);
    expect(prStore.getState().generationRequestId).toBeNull();
    expect(prStore.getState().generationError).toBeNull();
    expect(prStore.getState().title).toBe("Existing title");
    expect(prStore.getState().body).toBe("Existing body");
  });

  test("cancels in-flight AI generation and ignores stale results on root switch", async () => {
    const gitStore = createWorkspaceGitStore();
    const workflow = createGitWorkflowStore(gitStore);
    workflow.getState().syncWorkspaceGitSnapshot({
      workspaceId: "ws-1",
      worktreePath: null,
      revision: 1,
      currentBranch: "feat/a",
    });

    let resolveCommit = (_v: { message: string }) => {};
    const commitFake = installFakeTauriBridge({
      handlers: {
        agent_git_generate_commit_message: () =>
          new Promise<{ message: string }>((resolve) => {
            resolveCommit = resolve;
          }),
        agent_cancel_text_generation: () => undefined,
      },
    });

    const commitPromise = workflow.getState().generateCommitMessage();
    const commitReqId = workflow.getState().commitGenerationRequestId;
    expect(commitReqId).toBeTruthy();

    workflow.getState().syncWorkspaceGitSnapshot({
      workspaceId: "ws-2",
      worktreePath: null,
      revision: 1,
      currentBranch: "main",
    });
    expect(workflow.getState().commitGeneratingMessage).toBe(false);
    expect(workflow.getState().commitGenerationRequestId).toBeNull();
    expect(
      commitFake.invokes.some(
        (i) =>
          i.command === "agent_cancel_text_generation" &&
          (i.args as { requestId?: string })?.requestId === commitReqId,
      ),
    ).toBe(true);

    resolveCommit({ message: "stale commit message" });
    expect(await commitPromise).toBe(false);
    expect(workflow.getState().commitMessageDraft).toBe("");

    resetTauriBridge();
    const prStore = createPullRequestStore();
    prStore.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: "ws-1::root",
      branchName: "feat/a",
      threadId: "t-1",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    prStore.setState({ dialogOpen: true, baseBranch: "main" });

    let resolvePr = (_v: { title: string; body: string }) => {};
    const prFake = installFakeTauriBridge({
      handlers: {
        agent_pr_generate_draft: () =>
          new Promise<{ title: string; body: string }>((resolve) => {
            resolvePr = resolve;
          }),
        agent_cancel_text_generation: () => undefined,
      },
    });

    const prPromise = prStore.getState().generatePullRequestDraft();
    const prReqId = prStore.getState().generationRequestId;
    expect(prReqId).toBeTruthy();

    prStore.getState().syncExecutionRoot({
      workspaceId: "ws-2",
      worktreePath: null,
      rootKey: "ws-2::root",
      branchName: "feat/b",
      threadId: "t-2",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });
    expect(prStore.getState().generatingDraft).toBe(false);
    expect(prStore.getState().generationRequestId).toBeNull();
    expect(
      prFake.invokes.some(
        (i) =>
          i.command === "agent_cancel_text_generation" &&
          (i.args as { requestId?: string })?.requestId === prReqId,
      ),
    ).toBe(true);

    resolvePr({ title: "stale title", body: "stale body" });
    expect(await prPromise).toBe(false);
    expect(prStore.getState().title).toBe("");
    expect(prStore.getState().body).toBe("");
  });

  test("renders AI generate buttons and conflict Send-to-Agent buttons across Commit, PR, and Merge-Back surfaces", () => {
    const conflictStatus = {
      summary: {
        available: true,
        reason: null,
        repoRoot: "/repo",
        currentBranch: "feat/x",
        upstreamBranch: "origin/feat/x",
        detachedHead: false,
        headOid: "abc1234",
        headCommitMessage: "init",
        preparedCommitMessage: null,
        aheadCount: 1,
        behindCount: 0,
        remotes: ["origin"],
        stagedCount: 0,
        unstagedCount: 1,
        untrackedCount: 0,
        conflictedCount: 1,
        operationInProgress: "merge",
        userName: "Dev",
        userEmail: "dev@example.com",
      },
      staged: [],
      unstaged: [
        {
          path: "src/conflict.ts",
          workspaceRelativePath: "src/conflict.ts",
          kind: "conflicted",
          binary: false,
          additions: 0,
          deletions: 0,
        },
      ],
    } as unknown as GitStatusSnapshot;

    const commitHtml = renderWrapped(
      <GitCommitDialogBody
        status={conflictStatus}
        platform="windows"
        includeUnstaged={true}
        message=""
        mutationPending={false}
        errorKey={null}
        errorDetail={null}
        onMessageChange={() => {}}
        onGenerateMessage={() => {}}
        onResolveConflictsWithAgent={() => {}}
        onIncludeUnstagedChange={() => {}}
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(commitHtml).toContain('data-testid="git-commit-generate-button"');
    expect(commitHtml).toContain(
      'data-testid="git-commit-resolve-conflicts-agent"',
    );

    const prepareResult = {
      unavailableReason: null,
      message: null,
      forgeKind: "github",
      host: "github.com",
      repositoryKey: "org/repo",
      headBranch: "feat/x",
      headOwner: null,
      defaultBaseBranch: "main",
      targetRemoteName: "origin",
      pushRemoteName: "origin",
      availableTargetRemotes: [],
      isCrossRepoFork: false,
      branchPushed: true,
      aheadCount: 0,
      behindCount: 0,
      suggestedTitle: "",
      suggestedBody: "",
      existingPullRequest: null,
      compareUrl: null,
    } as unknown as PreparePullRequestResult;

    const prHtml = renderWrapped(
      <GitPullRequestDialogBody
        preparing={false}
        prepareResult={prepareResult}
        prepareError={null}
        prepareErrorId={null}
        baseBranch="main"
        title=""
        body=""
        draft={false}
        creating={false}
        createResult={null}
        createError={null}
        createErrorCode={null}
        createErrorId={null}
        onBaseBranchChange={() => {}}
        onTitleChange={() => {}}
        onBodyChange={() => {}}
        onDraftChange={() => {}}
        onGenerateDraft={() => {}}
        onRecheck={() => {}}
        onPushBranchFirst={() => {}}
        onSubmit={() => {}}
        onViewStatus={() => {}}
        onOpenInBrowser={() => {}}
        onClose={() => {}}
      />,
    );
    expect(prHtml).toContain('data-testid="pr-generate-draft-button"');

    const mergeBackHtml = renderWrapped(
      <WorktreeMergeBackPanel
        panel={{
          worktreePath: "/wt/a",
          sourceBranch: "feat/a",
          targetBranch: "main",
          targetOptions: ["main"],
          loadingTargets: false,
          strategy: "merge_commit",
          removeAfterMerge: false,
          errorMessage: "Merge conflicts detected",
          conflictFiles: ["src/a.ts"],
          blockers: [],
        }}
        merging={false}
        onTargetBranchChange={() => {}}
        onStrategyChange={() => {}}
        onRemoveAfterMergeChange={() => {}}
        onResolveConflictsWithAgent={() => {}}
        onCancel={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(mergeBackHtml).toContain(
      'data-testid="worktree-merge-resolve-conflicts-agent"',
    );
  });
});
