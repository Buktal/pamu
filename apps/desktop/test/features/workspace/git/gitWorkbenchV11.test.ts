/**
 * Unit and static-markup tests for Git 1.1 workbench capabilities:
 * - History tab commit list and expandable file rows (`GitCommitHistoryList`)
 * - Commit amend eligibility, prefill, message-only submit, and pushed-HEAD guard
 * - Standalone local branch deletion safe -> force escalation and worktree/current blocks
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  GitCommitFileEntry,
  GitCommitRequest,
  GitCommitSummary,
  GitStatusSnapshot,
  GitStatusSummary,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { Dialog } from "@/components/ui/dialog";
import { GitCommitHistoryList } from "@/features/workspace/changes/GitCommitHistoryList";
import { createWorkspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import { GitCommitDialogBody } from "@/features/workspace/git-workflow/GitCommitDialog";
import { GitDeleteBranchDialogBody } from "@/features/workspace/git-workflow/GitDeleteBranchDialog";
import {
  evaluateCommitAmendEligibility,
  evaluateCommitSubmitGuard,
} from "@/features/workspace/git-workflow/gitWorkflowModel";
import { createGitWorkflowStore } from "@/features/workspace/git-workflow/gitWorkflowStore";
import i18n from "@/i18n";
import { createExecutionRootTarget } from "@/lib/executionRoot";

function makeSummary(
  overrides: Partial<GitStatusSummary> = {},
): GitStatusSummary {
  return {
    available: true,
    reason: null,
    repoRoot: "/repo",
    workspacePrefix: null,
    currentBranch: "feat/workbench",
    detachedHead: false,
    headOid: "1111111111111111111111111111111111111111",
    upstreamBranch: "origin/feat/workbench",
    aheadCount: 1,
    behindCount: 0,
    defaultBranch: "main",
    remotes: ["origin"],
    dirty: false,
    stagedCount: 0,
    unstagedCount: 0,
    conflictedCount: 0,
    totalAdditions: 0,
    totalDeletions: 0,
    operationInProgress: null,
    userName: "Pamu Dev",
    userEmail: "dev@pamu.app",
    preparedCommitMessage: null,
    headCommitMessage: "feat: initial workbench commit",
    ...overrides,
  };
}

function makeSnapshot(
  summaryOverrides: Partial<GitStatusSummary> = {},
): GitStatusSnapshot {
  return {
    workspaceId: "ws-v11",
    worktreePath: null,
    executionRootKey: "ws-v11::main",
    summary: makeSummary(summaryOverrides),
    staged: [],
    unstaged: [],
  };
}

const mainRoot = (workspaceId: string) =>
  createExecutionRootTarget({ workspaceId, worktreePath: null });

afterEach(() => {
  resetTestTransports();
});

describe("Git 1.1 commit amend eligibility & submit guards", () => {
  test("blocks amend on unborn HEAD, active operations, and conflicts", () => {
    const unborn = evaluateCommitAmendEligibility(
      makeSummary({ headOid: null, headCommitMessage: null }),
    );
    expect(unborn.canAmend).toBe(false);
    expect(unborn.disabledReasonKey).toBe("git.commitAmendDisabledUnborn");

    const mergeOp = evaluateCommitAmendEligibility(
      makeSummary({ operationInProgress: "merge" }),
    );
    expect(mergeOp.canAmend).toBe(false);
    expect(mergeOp.disabledReasonKey).toBe("git.commitAmendDisabledOperation");

    const conflicted = evaluateCommitAmendEligibility(
      makeSummary({ conflictedCount: 2 }),
    );
    expect(conflicted.canAmend).toBe(false);
  });

  test("flags pushed HEAD when upstreamBranch exists and aheadCount is 0", () => {
    const pushed = evaluateCommitAmendEligibility(
      makeSummary({ upstreamBranch: "origin/feat/workbench", aheadCount: 0 }),
    );
    expect(pushed.canAmend).toBe(true);
    expect(pushed.isHeadPushed).toBe(true);

    const unpushed = evaluateCommitAmendEligibility(
      makeSummary({ upstreamBranch: "origin/feat/workbench", aheadCount: 2 }),
    );
    expect(unpushed.canAmend).toBe(true);
    expect(unpushed.isHeadPushed).toBe(false);
  });

  test("allows message-only amend when there are zero working-tree changes", () => {
    const cleanSnapshot = makeSnapshot();
    const normalGuard = evaluateCommitSubmitGuard({
      status: cleanSnapshot,
      includeUnstaged: false,
      message: "feat: reword",
      pending: false,
      amend: false,
    });
    expect(normalGuard).toEqual({
      canSubmit: false,
      blockReason: "no_changes",
    });

    const amendGuard = evaluateCommitSubmitGuard({
      status: cleanSnapshot,
      includeUnstaged: false,
      message: "feat: reword",
      pending: false,
      amend: true,
    });
    expect(amendGuard).toEqual({ canSubmit: true, blockReason: null });
  });
});

describe("Git 1.1 store workflows (amend & branch delete)", () => {
  test("auto-enables amend and prefills headCommitMessage on clean tree, and submits amend: true", async () => {
    const requests: GitCommitRequest[] = [];
    installTestTransports({
      agent: {
        getGitStatus: async () =>
          makeSnapshot({
            headCommitMessage: "feat: previous headline\n\ndetails",
            aheadCount: 1,
          }),
        commitGitChanges: async (req) => {
          requests.push(req);
          return {
            commitOid: "2222222222222222222222222222222222222222",
            branch: "feat/workbench",
            summary: makeSummary({ headCommitMessage: req.message }),
          };
        },
      },
    });

    const gitStore = createWorkspaceGitStore();
    await gitStore.getState().bindExecutionRoot(mainRoot("ws-v11"));
    const workflow = createGitWorkflowStore(gitStore);

    workflow.getState().openCommitDialog();
    expect(workflow.getState().commitAmend).toBe(true);
    expect(workflow.getState().commitMessageDraft).toBe(
      "feat: previous headline\n\ndetails",
    );

    workflow.getState().setCommitMessage("feat: amended headline");
    const ok = await workflow.getState().submitCommit();
    expect(ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.amend).toBe(true);
    expect(requests[0]?.message).toBe("feat: amended headline");
    expect(workflow.getState().commitAmend).toBe(false);
  });

  test("escalates unmerged branch delete from -d to explicit -D confirmation and surfaces worktree errors", async () => {
    const deleteCalls: Array<{ branchName: string; force: boolean }> = [];
    installTestTransports({
      agent: {
        getGitStatus: async () => makeSnapshot(),
        deleteGitBranch: async (req) => {
          const force = Boolean(req.force);
          deleteCalls.push({ branchName: req.branchName, force });
          if (req.branchName === "feat/worktree-locked") {
            return {
              ok: false,
              kind: "branch_in_other_worktree",
              branchName: req.branchName,
              created: false,
              didChange: false,
              affectedPaths: [],
              message: "Checked out in another worktree",
              detail: null,
              summary: makeSummary(),
            };
          }
          if (!force) {
            return {
              ok: false,
              kind: "branch_not_merged",
              branchName: req.branchName,
              created: false,
              didChange: false,
              affectedPaths: [],
              message: "Not fully merged",
              detail: null,
              summary: makeSummary(),
            };
          }
          return {
            ok: true,
            kind: "ok",
            branchName: req.branchName,
            created: false,
            didChange: true,
            affectedPaths: [],
            message: "Deleted branch",
            detail: null,
            summary: makeSummary(),
          };
        },
      },
    });

    const gitStore = createWorkspaceGitStore();
    await gitStore.getState().bindExecutionRoot(mainRoot("ws-v11"));
    const workflow = createGitWorkflowStore(gitStore);

    // 1. Safe delete blocked -> escalates to force confirmation
    workflow.getState().openDeleteBranchDialog("feat/unmerged");
    const firstTry = await workflow.getState().submitDeleteBranch(false);
    expect(firstTry).toBe(false);
    expect(workflow.getState().deleteBranchForceRequired).toBe(true);
    expect(workflow.getState().deleteBranchErrorKey).toBe(
      "git.errorBranchNotMerged",
    );

    // 2. Explicit force delete succeeds and closes dialog
    const secondTry = await workflow.getState().submitDeleteBranch(true);
    expect(secondTry).toBe(true);
    expect(workflow.getState().deleteBranchTarget).toBeNull();
    expect(deleteCalls).toEqual([
      { branchName: "feat/unmerged", force: false },
      { branchName: "feat/unmerged", force: true },
    ]);

    // 3. Worktree-locked branch surfaces structured error without force escalation
    workflow.getState().openDeleteBranchDialog("feat/worktree-locked");
    const wtTry = await workflow.getState().submitDeleteBranch(false);
    expect(wtTry).toBe(false);
    expect(workflow.getState().deleteBranchForceRequired).toBe(false);
    expect(workflow.getState().deleteBranchErrorKey).toBe(
      "git.errorBranchInOtherWorktree",
    );
  });
});

describe("Git 1.1 static-markup UI rendering", () => {
  test("renders History commit list with expanded file entries and pagination button", () => {
    const commit: GitCommitSummary = {
      oid: "abcdef1234567890abcdef1234567890abcdef12",
      shortOid: "abcdef1",
      subject: "feat: add git history viewer",
      authorName: "Alice",
      authoredAt: Math.floor(Date.now() / 1000) - 300,
      parentOids: ["0000000000000000000000000000000000000000"],
    };
    const file: GitCommitFileEntry = {
      path: "src/history.ts",
      workspaceRelativePath: "src/history.ts",
      originalPath: null,
      kind: "added",
      additions: 42,
      deletions: 0,
      isBinary: false,
    };

    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(GitCommitHistoryList, {
          commits: [commit],
          hasMore: true,
          loading: false,
          loadingMore: false,
          error: null,
          expandedOid: commit.oid,
          filesByOid: { [commit.oid]: [file] },
          filesLoadingOid: null,
          filesErrorByOid: {},
          selectedFile: { commitOid: commit.oid, shortOid: "abcdef1", file },
          onToggleCommit: () => {},
          onSelectFile: () => {},
          onLoadMore: () => {},
          onRetry: () => {},
        }),
      ),
    );

    expect(html).toContain("feat: add git history viewer");
    expect(html).toContain("abcdef1");
    expect(html).toContain("history.ts");
    expect(html).toContain("+42");
    expect(html).toContain('data-testid="git-history-load-more"');
  });

  test("renders Commit Dialog amend warning and Delete Branch force confirmation", () => {
    const pushedSnapshot = makeSnapshot({
      upstreamBranch: "origin/feat/workbench",
      aheadCount: 0,
    });
    const commitHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          Dialog,
          { open: true },
          createElement(GitCommitDialogBody, {
            status: pushedSnapshot,
            platform: "macos",
            amend: true,
            includeUnstaged: false,
            message: "feat: reword pushed commit",
            mutationPending: false,
            errorKey: null,
            errorDetail: null,
            onMessageChange: () => {},
            onAmendChange: () => {},
            onIncludeUnstagedChange: () => {},
            onSubmit: () => {},
            onCancel: () => {},
          }),
        ),
      ),
    );
    expect(commitHtml).toContain('data-testid="git-commit-amend"');
    expect(commitHtml).toContain(
      'data-testid="git-commit-amend-pushed-warning"',
    );

    const deleteHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(GitDeleteBranchDialogBody, {
          branchName: "feat/unmerged",
          forceRequired: true,
          pending: false,
          errorKey: "git.errorBranchNotMerged",
          errorDetail: null,
          onConfirm: () => {},
          onCancel: () => {},
        }),
      ),
    );
    expect(deleteHtml).toContain(
      'data-testid="git-delete-branch-force-confirm"',
    );
    expect(deleteHtml).toContain('data-testid="git-delete-branch-error"');
  });
});
