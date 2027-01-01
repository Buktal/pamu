/**
 * Unit tests for the shared Git workflow Zustand store (`gitWorkflowStore`).
 * Covers branch loading & external `onGitChanged` branch-cache invalidation,
 * create-branch validation & errors, 2-step switch-assist commit + auto-retry switch,
 * and local commit dialog scope + draft preservation on failure.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  GitBranchListResult,
  GitBranchMutationResult,
  GitChangeEntry,
  GitCommitRequest,
  GitCommitResult,
  GitStatusSnapshot,
} from "@pamu/contracts";
import { createToastCapture } from "#test/support/toastCapture";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { createWorkspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import { createGitWorkflowStore } from "@/features/workspace/git-workflow/gitWorkflowStore";
import i18n from "@/i18n";
import {
  buildExecutionRootKey,
  createExecutionRootTarget,
} from "@/lib/executionRoot";

// Creates a main execution-root target fixture for workflow store tests.
function mainRoot(workspaceId: string) {
  return createExecutionRootTarget({
    workspaceId,
    workspacePath: `/repo/${workspaceId}`,
  });
}

// Creates a minimal GitChangeEntry fixture for workflow store tests.
function makeEntry(
  overrides: Partial<GitChangeEntry> & Pick<GitChangeEntry, "path" | "kind">,
): GitChangeEntry {
  return {
    workspaceRelativePath: overrides.path,
    originalPath: null,
    additions: 4,
    deletions: 1,
    isBinary: false,
    staged: false,
    conflicted: overrides.kind === "conflicted",
    untracked: overrides.kind === "untracked",
    ...overrides,
  };
}

// Creates a minimal GitStatusSnapshot fixture for custom transport tests.
function makeSnapshot(
  branch: string,
  overrides?: {
    staged?: GitChangeEntry[];
    unstaged?: GitChangeEntry[];
    operationInProgress?: "merge" | "rebase" | "cherry_pick" | "revert" | null;
    userName?: string | null;
    userEmail?: string | null;
  },
): GitStatusSnapshot {
  const staged = overrides?.staged ?? [];
  const unstaged = overrides?.unstaged ?? [];
  return {
    workspaceId: "ws-1",
    worktreePath: null,
    executionRootKey: "",
    summary: {
      available: true,
      reason: null,
      repoRoot: "/repo",
      workspacePrefix: null,
      currentBranch: branch,
      detachedHead: false,
      headOid: "1234567890abcdef1234567890abcdef12345678",
      upstreamBranch: null,
      aheadCount: 0,
      behindCount: 0,
      defaultBranch: "main",
      remotes: [],
      dirty: staged.length > 0 || unstaged.length > 0,
      unstagedCount: unstaged.length,
      stagedCount: staged.length,
      conflictedCount: unstaged.filter((e) => e.conflicted).length,
      totalAdditions: [...staged, ...unstaged].reduce(
        (sum, entry) => sum + entry.additions,
        0,
      ),
      totalDeletions: [...staged, ...unstaged].reduce(
        (sum, entry) => sum + entry.deletions,
        0,
      ),
      userName:
        overrides?.userName !== undefined ? overrides.userName : "Tester",
      userEmail:
        overrides?.userEmail !== undefined
          ? overrides.userEmail
          : "tester@pamu.local",
      operationInProgress: overrides?.operationInProgress ?? null,
      preparedCommitMessage: null,
      headCommitMessage: null,
    },
    staged,
    unstaged,
  };
}

afterEach(() => {
  resetTestTransports();
});

describe("gitWorkflowStore", () => {
  test("invalidates cached local branch list when external onGitChanged bumps revision or switches branch", async () => {
    let activeBranch = "main";
    let listBranchCalls = 0;

    installTestTransports({
      agent: {
        getGitStatus: async () => makeSnapshot(activeBranch),
        getGitDiff: async ({ path, scope }) => ({
          path,
          scope,
          patch: "",
          oldContent: null,
          newContent: null,
          isBinary: false,
          truncated: false,
          byteLength: 0,
          limitBytes: 8 * 1024 * 1024,
        }),
        stageGitFiles: async () => makeSnapshot(activeBranch),
        unstageGitFiles: async () => makeSnapshot(activeBranch),
        listGitBranches: async (): Promise<GitBranchListResult> => {
          listBranchCalls += 1;
          return {
            available: true,
            reason: null,
            currentBranch: activeBranch,
            detachedHead: false,
            branches: [
              {
                name: "main",
                isCurrent: activeBranch === "main",
                headOid: "111",
                lastCommitTimestamp: 200,
              },
              {
                name: "feat/external",
                isCurrent: activeBranch === "feat/external",
                headOid: "222",
                lastCommitTimestamp: 300,
              },
            ],
          };
        },
        switchGitBranch: async () => {
          throw new Error("not used");
        },
        createGitBranch: async () => {
          throw new Error("not used");
        },
        commitGitChanges: async () => {
          throw new Error("not used");
        },
      },
    });

    const gitStore = createWorkspaceGitStore();
    const workflowStore = createGitWorkflowStore(gitStore);

    await gitStore.getState().bindExecutionRoot(mainRoot("ws-1"));
    await workflowStore.getState().loadBranches();
    expect(listBranchCalls).toBe(1);
    expect(workflowStore.getState().branchesResult?.currentBranch).toBe("main");

    // Simulate external terminal `git switch feat/external` emitting onGitChanged.
    activeBranch = "feat/external";
    await gitStore.getState().handleGitChangedEvent({
      workspaceId: "ws-1",
      worktreePath: null,
      executionRootKey: "",
      repoRoot: "/repo",
      currentBranch: "feat/external",
      detachedHead: false,
      revision: 2,
    });
    workflowStore.getState().syncWorkspaceGitSnapshot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: buildExecutionRootKey("ws-1", null),
      revision: gitStore.getState().revision,
      currentBranch: gitStore.getState().status?.summary.currentBranch ?? null,
    });

    // Cached stale branch list MUST be invalidated immediately!
    expect(workflowStore.getState().branchesResult).toBeNull();

    // Next load fetches fresh branches reflecting the external switch.
    await workflowStore.getState().loadBranches();
    expect(listBranchCalls).toBe(2);
    expect(workflowStore.getState().branchesResult?.currentBranch).toBe(
      "feat/external",
    );
  });

  test("handles overwrite conflict with 2-step switch-assist commit and automatic branch switch retry", async () => {
    let currentBranch = "feat/wip";
    let committed = false;
    let switchAttempts = 0;
    let commitPayload: GitCommitRequest | null = null;
    const toast = createToastCapture();

    installTestTransports({
      agent: {
        getGitStatus: async () =>
          makeSnapshot(currentBranch, {
            unstaged: committed
              ? []
              : [
                  makeEntry({
                    path: "src/shared.ts",
                    kind: "modified",
                    additions: 9,
                    deletions: 2,
                  }),
                ],
          }),
        getGitDiff: async ({ path, scope }) => ({
          path,
          scope,
          patch: "",
          oldContent: null,
          newContent: null,
          isBinary: false,
          truncated: false,
          byteLength: 0,
          limitBytes: 8 * 1024 * 1024,
        }),
        stageGitFiles: async () => makeSnapshot(currentBranch),
        unstageGitFiles: async () => makeSnapshot(currentBranch),
        listGitBranches: async () => ({
          available: true,
          reason: null,
          currentBranch,
          detachedHead: false,
          branches: [
            {
              name: "feat/wip",
              isCurrent: currentBranch === "feat/wip",
              headOid: "111",
              lastCommitTimestamp: 200,
            },
            {
              name: "main",
              isCurrent: currentBranch === "main",
              headOid: "222",
              lastCommitTimestamp: 100,
            },
          ],
        }),
        switchGitBranch: async ({
          branchName,
        }): Promise<GitBranchMutationResult> => {
          switchAttempts += 1;
          if (!committed) {
            return {
              ok: false,
              kind: "tracked_changes_would_be_overwritten",
              branchName,
              created: false,
              didChange: false,
              affectedPaths: ["src/shared.ts"],
              message: "Local changes would be overwritten",
              detail: null,
              summary: makeSnapshot(currentBranch).summary,
            };
          }
          currentBranch = branchName;
          return {
            ok: true,
            kind: "ok",
            branchName,
            created: false,
            didChange: true,
            affectedPaths: [],
            message: null,
            detail: null,
            summary: makeSnapshot(currentBranch).summary,
          };
        },
        createGitBranch: async () => {
          throw new Error("not used");
        },
        commitGitChanges: async (request): Promise<GitCommitResult> => {
          commitPayload = request;
          committed = true;
          return {
            commitOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            branch: currentBranch,
            summary: makeSnapshot(currentBranch).summary,
          };
        },
      },
    });

    const gitStore = createWorkspaceGitStore();
    const workflowStore = createGitWorkflowStore(gitStore);
    try {
      await gitStore.getState().bindExecutionRoot(mainRoot("ws-1"));

      // Attempt switch -> enters Step 1 ("blocked") with resolved affected files.
      const firstSwitchOk = await workflowStore
        .getState()
        .requestSwitchBranch("main");
      expect(firstSwitchOk).toBe(false);
      expect(switchAttempts).toBe(1);
      expect(workflowStore.getState().switchAssistStep).toBe("blocked");
      expect(
        workflowStore.getState().switchAssistContext?.affectedFiles,
      ).toEqual([
        {
          path: "src/shared.ts",
          workspaceRelativePath: "src/shared.ts",
          kind: "modified",
          additions: 9,
          deletions: 2,
          isBinary: false,
        },
      ]);

      // Advance to Step 2 ("commit"), enter commit message, and submit.
      workflowStore.getState().proceedSwitchAssistToCommit();
      expect(workflowStore.getState().switchAssistStep).toBe("commit");

      workflowStore
        .getState()
        .setSwitchAssistCommitMessage("chore: save wip before switch");
      const assistResult = await workflowStore
        .getState()
        .submitSwitchAssistCommit();

      expect(assistResult).toBe(true);
      expect<GitCommitRequest | null>(commitPayload).toEqual({
        workspaceId: "ws-1",
        worktreePath: null,
        message: "chore: save wip before switch",
        includeUnstaged: true,
        paths: null,
        amend: false,
      });
      expect(switchAttempts).toBe(2);
      expect(gitStore.getState().status?.summary.currentBranch).toBe("main");
      expect(workflowStore.getState().switchAssistStep).toBeNull();
      expect(workflowStore.getState().switchAssistCommitDraft).toBe("");
      expect(toast.latestNotice()).toBe(
        i18n.t("git.switchBranchSuccess", { branch: "main" }),
      );
    } finally {
      toast.dispose();
    }
  });

  test("preserves switch-assist commit draft on failure and reports localized error for non-overwrite blocks", async () => {
    const toast = createToastCapture();
    installTestTransports({
      agent: {
        getGitStatus: async () =>
          makeSnapshot("feat/wip", {
            unstaged: [makeEntry({ path: "src/a.ts", kind: "modified" })],
          }),
        getGitDiff: async ({ path, scope }) => ({
          path,
          scope,
          patch: "",
          oldContent: null,
          newContent: null,
          isBinary: false,
          truncated: false,
          byteLength: 0,
          limitBytes: 8 * 1024 * 1024,
        }),
        stageGitFiles: async () => makeSnapshot("feat/wip"),
        unstageGitFiles: async () => makeSnapshot("feat/wip"),
        listGitBranches: async () => ({
          available: true,
          reason: null,
          currentBranch: "feat/wip",
          detachedHead: false,
          branches: [],
        }),
        switchGitBranch: async ({ branchName }) => {
          if (branchName === "blocked-conflict") {
            return {
              ok: false,
              kind: "conflicts_present",
              branchName,
              created: false,
              didChange: false,
              affectedPaths: [],
              message: "Conflicts present",
              detail: null,
              summary: makeSnapshot("feat/wip").summary,
            };
          }
          return {
            ok: false,
            kind: "untracked_changes_would_be_overwritten",
            branchName,
            created: false,
            didChange: false,
            affectedPaths: ["src/a.ts"],
            message: "Untracked overwrite",
            detail: null,
            summary: makeSnapshot("feat/wip").summary,
          };
        },
        createGitBranch: async () => ({
          ok: false,
          kind: "branch_already_exists",
          branchName: "main",
          created: false,
          didChange: false,
          affectedPaths: [],
          message: "Branch exists",
          detail: null,
          summary: makeSnapshot("feat/wip").summary,
        }),
        commitGitChanges: async () => {
          throw new Error("pre-commit hook failed: lint error");
        },
      },
    });

    const gitStore = createWorkspaceGitStore();
    const workflowStore = createGitWorkflowStore(gitStore);
    try {
      await gitStore.getState().bindExecutionRoot(mainRoot("ws-1"));

      // Non-overwrite error surfaces localized error toast without entering switch-assist.
      await workflowStore.getState().requestSwitchBranch("blocked-conflict");
      expect(workflowStore.getState().switchAssistStep).toBeNull();
      expect(toast.latestError()).toBe(i18n.t("git.errorConflictsPresent"));
    } finally {
      toast.dispose();
    }

    // Overwrite error -> Step 2 commit fails -> draft MUST be preserved for retry!
    await workflowStore.getState().requestSwitchBranch("main");
    workflowStore.getState().proceedSwitchAssistToCommit();
    workflowStore
      .getState()
      .setSwitchAssistCommitMessage("feat: keep my typed message");
    const ok = await workflowStore.getState().submitSwitchAssistCommit();
    expect(ok).toBe(false);
    expect(workflowStore.getState().switchAssistCommitDraft).toBe(
      "feat: keep my typed message",
    );
    expect(workflowStore.getState().switchAssistError).toContain(
      "pre-commit hook failed",
    );

    // Create branch duplicate error surfaces structured error key and keeps input draft.
    workflowStore.getState().openCreateBranchDialog();
    workflowStore.getState().setCreateBranchName("main");
    const created = await workflowStore.getState().submitCreateBranch();
    expect(created).toBe(false);
    expect(workflowStore.getState().createBranchName).toBe("main");
    expect(workflowStore.getState().createBranchErrorKey).toBe(
      "git.errorBranchAlreadyExists",
    );
  });

  test("local commit dialog respects stagedOnly vs includeUnstaged and preserves draft on failure while clearing on success", async () => {
    const receivedRequests: GitCommitRequest[] = [];
    let shouldFailCommit = true;

    const commitSnapshot: GitStatusSnapshot = {
      ...makeSnapshot("main", {
        staged: [
          makeEntry({
            path: "src/staged.ts",
            kind: "modified",
            staged: true,
            additions: 5,
            deletions: 1,
          }),
        ],
        unstaged: [
          makeEntry({
            path: "src/unstaged.ts",
            kind: "modified",
            staged: false,
            additions: 3,
            deletions: 0,
          }),
        ],
      }),
      workspaceId: "ws-commit",
    };

    installTestTransports({
      agent: {
        getGitStatus: async () => commitSnapshot,
        getGitDiff: async ({ path, scope }) => ({
          path,
          scope,
          patch: "",
          oldContent: null,
          newContent: null,
          isBinary: false,
          truncated: false,
          byteLength: 0,
          limitBytes: 8 * 1024 * 1024,
        }),
        listGitBranches: async () => ({
          available: true,
          reason: null,
          currentBranch: "main",
          detachedHead: false,
          branches: [],
        }),
        switchGitBranch: async () => {
          throw new Error("not used");
        },
        createGitBranch: async () => {
          throw new Error("not used");
        },
        commitGitChanges: async (request) => {
          receivedRequests.push(request);
          if (shouldFailCommit) {
            throw new Error("husky pre-commit rejected");
          }
          return {
            commitOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            branch: "main",
            summary: makeSnapshot("main").summary,
          };
        },
      },
    });

    const gitStore = createWorkspaceGitStore();
    await gitStore.getState().bindExecutionRoot(mainRoot("ws-commit"));

    const workflowStore = createGitWorkflowStore(gitStore);

    // Opening commit dialog with both staged & unstaged defaults includeUnstaged to false (stagedOnly).
    workflowStore.getState().openCommitDialog();
    expect(workflowStore.getState().commitDialogOpen).toBe(true);
    expect(workflowStore.getState().commitIncludeUnstaged).toBe(false);

    // Type multiline commit message and attempt commit -> fails -> draft MUST stay intact!
    workflowStore
      .getState()
      .setCommitMessage("feat: commit staged only\n\nBody details");
    const failedOk = await workflowStore.getState().submitCommit();
    expect(failedOk).toBe(false);
    expect(receivedRequests[0]).toEqual({
      workspaceId: "ws-commit",
      worktreePath: null,
      message: "feat: commit staged only\n\nBody details",
      includeUnstaged: false,
      paths: null,
      amend: false,
    });
    expect(workflowStore.getState().commitDialogOpen).toBe(true);
    expect(workflowStore.getState().commitMessageDraft).toBe(
      "feat: commit staged only\n\nBody details",
    );
    expect(workflowStore.getState().commitError).toContain(
      "husky pre-commit rejected",
    );

    // Toggle includeUnstaged = true and retry -> succeeds -> draft cleared and dialog closed!
    shouldFailCommit = false;
    workflowStore.getState().setCommitIncludeUnstaged(true);
    const successOk = await workflowStore.getState().submitCommit();
    expect(successOk).toBe(true);
    expect(receivedRequests[1]).toEqual({
      workspaceId: "ws-commit",
      worktreePath: null,
      message: "feat: commit staged only\n\nBody details",
      includeUnstaged: true,
      paths: null,
      amend: false,
    });
    expect(workflowStore.getState().commitDialogOpen).toBe(false);
    expect(workflowStore.getState().commitMessageDraft).toBe("");
    expect(workflowStore.getState().commitError).toBeNull();
  });

  test("resets dialog state on workspace switch", async () => {
    const workflowStore = createGitWorkflowStore(createWorkspaceGitStore());
    workflowStore.getState().openCreateBranchDialog();
    workflowStore.getState().setCreateBranchName("feat/new");
    workflowStore.getState().openCommitDialog();
    workflowStore.getState().setCommitMessage("feat: draft");

    // Switching active workspace resets open dialogs and drafts cleanly.
    workflowStore.getState().syncWorkspaceGitSnapshot({
      workspaceId: "ws-other",
      worktreePath: null,
      rootKey: buildExecutionRootKey("ws-other", null),
      revision: 1,
      currentBranch: "develop",
    });
    expect(workflowStore.getState().commitDialogOpen).toBe(false);
    expect(workflowStore.getState().commitMessageDraft).toBe("");
    expect(workflowStore.getState().createBranchOpen).toBe(false);
  });

  test("transitions cleanly to retry-switch when switch-assist commit succeeds but retry switch fails", async () => {
    let currentBranch = "feat/wip";
    let committed = false;
    let commitCalls = 0;
    let switchCalls = 0;
    let failSecondSwitch = true;

    installTestTransports({
      agent: {
        getGitStatus: async () =>
          makeSnapshot(currentBranch, {
            unstaged: committed
              ? []
              : [makeEntry({ path: "src/shared.ts", kind: "modified" })],
          }),
        getGitDiff: async ({ path, scope }) => ({
          path,
          scope,
          patch: "",
          oldContent: null,
          newContent: null,
          isBinary: false,
          truncated: false,
          byteLength: 0,
          limitBytes: 8 * 1024 * 1024,
        }),
        stageGitFiles: async () => makeSnapshot(currentBranch),
        unstageGitFiles: async () => makeSnapshot(currentBranch),
        listGitBranches: async () => ({
          available: true,
          reason: null,
          currentBranch,
          detachedHead: false,
          branches: [],
        }),
        switchGitBranch: async ({ branchName }) => {
          switchCalls += 1;
          if (!committed) {
            return {
              ok: false,
              kind: "tracked_changes_would_be_overwritten",
              branchName,
              created: false,
              didChange: false,
              affectedPaths: ["src/shared.ts"],
              message: "Local changes would be overwritten",
              detail: null,
              summary: makeSnapshot(currentBranch).summary,
            };
          }
          if (failSecondSwitch) {
            return {
              ok: false,
              kind: "branch_in_other_worktree",
              branchName,
              created: false,
              didChange: false,
              affectedPaths: [],
              message: "Branch is checked out in another worktree",
              detail: "fatal: 'main' is already used by worktree",
              summary: makeSnapshot(currentBranch).summary,
            };
          }
          currentBranch = branchName;
          return {
            ok: true,
            kind: "ok",
            branchName,
            created: false,
            didChange: true,
            affectedPaths: [],
            message: null,
            detail: null,
            summary: makeSnapshot(currentBranch).summary,
          };
        },
        createGitBranch: async () => {
          throw new Error("not used");
        },
        commitGitChanges: async () => {
          commitCalls += 1;
          committed = true;
          return {
            commitOid: "cccccccccccccccccccccccccccccccccccccccc",
            branch: currentBranch,
            summary: makeSnapshot(currentBranch).summary,
          };
        },
      },
    });

    const gitStore = createWorkspaceGitStore();
    const workflowStore = createGitWorkflowStore(gitStore);
    await gitStore.getState().bindExecutionRoot(mainRoot("ws-1"));

    await workflowStore.getState().requestSwitchBranch("main");
    expect(workflowStore.getState().switchAssistStep).toBe("blocked");

    workflowStore.getState().proceedSwitchAssistToCommit();
    workflowStore.getState().setSwitchAssistCommitMessage("feat: commit first");
    const submitOk = await workflowStore.getState().submitSwitchAssistCommit();

    expect(submitOk).toBe(false);
    expect(commitCalls).toBe(1);
    expect(switchCalls).toBe(2);
    // Already-committed draft must be cleared and step must advance to retry-switch (not stuck on commit).
    expect(workflowStore.getState().switchAssistCommitDraft).toBe("");
    expect(workflowStore.getState().switchAssistStep).toBe("retry-switch");
    expect(workflowStore.getState().switchAssistErrorKey).toBe(
      "git.errorBranchInOtherWorktree",
    );

    // Retrying switch directly calls switchGitBranch without calling commitGitChanges again!
    failSecondSwitch = false;
    const retryOk = await workflowStore.getState().retrySwitchAssistBranch();
    expect(retryOk).toBe(true);
    expect(commitCalls).toBe(1);
    expect(switchCalls).toBe(3);
    expect(workflowStore.getState().switchAssistStep).toBeNull();
    expect(gitStore.getState().status?.summary.currentBranch).toBe("main");
  });

  test("sets localized commitErrorKey for conflicts_present and operation_in_progress guards", async () => {
    const conflictSnapshot: GitStatusSnapshot = {
      ...makeSnapshot("main", {
        unstaged: [
          makeEntry({
            path: "src/conflict.ts",
            kind: "conflicted",
            conflicted: true,
          }),
        ],
      }),
      workspaceId: "ws-conflict",
    };
    const rebaseSnapshot: GitStatusSnapshot = {
      ...makeSnapshot("main", {
        operationInProgress: "rebase",
        staged: [
          makeEntry({ path: "src/a.ts", kind: "modified", staged: true }),
        ],
      }),
      workspaceId: "ws-rebase",
    };
    installTestTransports({
      agent: {
        getGitStatus: async (workspaceId) =>
          workspaceId === "ws-rebase" ? rebaseSnapshot : conflictSnapshot,
        getGitDiff: async ({ path, scope }) => ({
          path,
          scope,
          patch: "",
          oldContent: null,
          newContent: null,
          isBinary: false,
          truncated: false,
          byteLength: 0,
          limitBytes: 8 * 1024 * 1024,
        }),
      },
    });
    const gitStore = createWorkspaceGitStore();
    await gitStore.getState().bindExecutionRoot(mainRoot("ws-conflict"));
    const workflowStore = createGitWorkflowStore(gitStore);

    workflowStore.getState().openCommitDialog();
    workflowStore.getState().setCommitMessage("fix: resolve");
    expect(await workflowStore.getState().submitCommit()).toBe(false);
    expect(workflowStore.getState().commitErrorKey).toBe(
      "git.errorConflictsPresent",
    );

    await gitStore.getState().bindExecutionRoot(mainRoot("ws-rebase"));
    workflowStore.getState().openCommitDialog();
    workflowStore.getState().setCommitMessage("chore: during rebase");
    expect(await workflowStore.getState().submitCommit()).toBe(false);
    expect(workflowStore.getState().commitErrorKey).toBe(
      "git.errorOperationInProgress",
    );
  });

  test("drops concurrent branch switch, branch create, and commit mutations while mutationPending is true", async () => {
    let switchCalls = 0;
    let createCalls = 0;
    let commitCalls = 0;
    let resolveSwitch!: (result: {
      ok: true;
      kind: "ok";
      branchName: string;
      created: boolean;
      didChange: boolean;
      affectedPaths: string[];
      message: null;
      detail: null;
      summary: GitStatusSnapshot["summary"];
    }) => void;

    installTestTransports({
      agent: {
        getGitStatus: async () => makeSnapshot("main"),
        getGitDiff: async () => ({
          path: "src/a.ts",
          scope: "staged",
          patch: "",
          oldContent: null,
          newContent: null,
          isBinary: false,
          truncated: false,
          byteLength: 0,
          limitBytes: 8 * 1024 * 1024,
        }),
        stageGitFiles: async () => makeSnapshot("main"),
        unstageGitFiles: async () => makeSnapshot("main"),
        discardGitFiles: async () => makeSnapshot("main"),
        stashPushGitChanges: async () => makeSnapshot("main"),
        stashPopGitChanges: async () => makeSnapshot("main"),
        fetchGitRemote: async () => {
          const snapshot = makeSnapshot("main");
          return {
            ok: true,
            status: "ok",
            operationId: "op-fetch",
            failureKind: null,
            message: null,
            outputExcerpt: null,
            outputTruncated: false,
            summary: snapshot.summary,
            snapshot,
          };
        },
        pullGitRemote: async () => {
          const snapshot = makeSnapshot("main");
          return {
            ok: true,
            status: "ok",
            operationId: "op-pull",
            failureKind: null,
            message: null,
            outputExcerpt: null,
            outputTruncated: false,
            summary: snapshot.summary,
            snapshot,
          };
        },
        listGitBranches: async () => ({
          available: true,
          reason: null,
          currentBranch: "main",
          detachedHead: false,
          branches: [],
        }),
        switchGitBranch: () => {
          switchCalls += 1;
          return new Promise((resolve) => {
            resolveSwitch = resolve;
          });
        },
        createGitBranch: async () => {
          createCalls += 1;
          return {
            ok: true,
            kind: "ok",
            branchName: "feat/x",
            created: true,
            didChange: true,
            affectedPaths: [],
            message: null,
            detail: null,
            summary: makeSnapshot("feat/x").summary,
          };
        },
        commitGitChanges: async () => {
          commitCalls += 1;
          return {
            commitOid: "ddddddd",
            branch: "main",
            summary: makeSnapshot("main").summary,
          };
        },
      },
    });
    const gitStore = createWorkspaceGitStore();
    const workflowStore = createGitWorkflowStore(gitStore);
    await gitStore.getState().bindExecutionRoot(mainRoot("ws-wf-lock"));

    const firstSwitch = workflowStore.getState().requestSwitchBranch("develop");
    const concurrentSwitch = workflowStore
      .getState()
      .requestSwitchBranch("develop");
    workflowStore.getState().setCreateBranchName("feat/x");
    const concurrentCreate = workflowStore.getState().submitCreateBranch();
    workflowStore.getState().setCommitMessage("chore: lock");
    const concurrentCommit = workflowStore.getState().submitCommit();

    expect(await concurrentSwitch).toBe(false);
    expect(await concurrentCreate).toBe(false);
    expect(await concurrentCommit).toBe(false);
    expect(switchCalls).toBe(1);
    expect(createCalls).toBe(0);
    expect(commitCalls).toBe(0);

    resolveSwitch({
      ok: true,
      kind: "ok",
      branchName: "develop",
      created: false,
      didChange: false,
      affectedPaths: [],
      message: null,
      detail: null,
      summary: makeSnapshot("develop").summary,
    });
    expect(await firstSwitch).toBe(true);
  });

  test("openCommitDialog prefills preparedCommitMessage only when draft is empty", async () => {
    const base = makeSnapshot("main");
    const withPrepared: GitStatusSnapshot = {
      ...base,
      summary: {
        ...base.summary,
        operationInProgress: "merge",
        preparedCommitMessage: "Merge branch 'feature'\n",
        headCommitMessage: null,
      },
    };
    installTestTransports({
      agent: {
        getGitStatus: async () => withPrepared,
      },
    });
    const gitStore = createWorkspaceGitStore();
    const workflowStore = createGitWorkflowStore(gitStore);
    await gitStore.getState().bindExecutionRoot(mainRoot("ws-prefill"));

    workflowStore.getState().openCommitDialog();
    expect(workflowStore.getState().commitMessageDraft).toBe(
      "Merge branch 'feature'",
    );

    workflowStore.getState().setCommitMessage("Custom user draft");
    workflowStore.getState().closeCommitDialog();
    workflowStore.getState().openCommitDialog();
    expect(workflowStore.getState().commitMessageDraft).toBe(
      "Custom user draft",
    );
  });
});
