/**
 * Unit tests for remote Git push workflow state & store orchestration (`gitWorkflowStore`),
 * covering push preview loading, multi-remote switching, default-branch confirmation gate,
 * in-flight push cancellation & dismissal lock, structured `GitPushFailureKind` handling,
 * and `Commit & Push` flows (normal, default-branch redirect, partial-success retry).
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  GitChangeEntry,
  GitCommitRequest,
  GitPushBranchRequest,
  GitPushBranchResult,
  GitPushPreview,
  GitPushPreviewRequest,
  GitStatusSnapshot,
} from "@pamu/contracts";
import { createToastCapture } from "#test/support/toastCapture";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import type { AgentTransport } from "@/agent/transport";
import { createWorkspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import {
  formatPushFailureDetails,
  shouldShowComposerGitPill,
} from "@/features/workspace/git-workflow/gitPushModel";
import { createGitWorkflowStore } from "@/features/workspace/git-workflow/gitWorkflowStore";
import i18n from "@/i18n";
import { createExecutionRootTarget } from "@/lib/executionRoot";

// Creates a main execution-root target fixture for push workflow tests.
function mainRoot(workspaceId: string) {
  return createExecutionRootTarget({
    workspaceId,
    workspacePath: `/repo/${workspaceId}`,
  });
}

// Creates a minimal GitChangeEntry fixture.
function makeEntry(path: string): GitChangeEntry {
  return {
    path,
    workspaceRelativePath: path,
    originalPath: null,
    kind: "modified",
    additions: 5,
    deletions: 2,
    isBinary: false,
    staged: true,
    conflicted: false,
    untracked: false,
  };
}

// Creates a customizable GitStatusSnapshot fixture with remote metadata.
function makeSnapshot(overrides?: {
  branch?: string;
  defaultBranch?: string | null;
  remotes?: string[];
  aheadCount?: number;
  detachedHead?: boolean;
  staged?: GitChangeEntry[];
}): GitStatusSnapshot {
  const staged = overrides?.staged ?? [];
  return {
    workspaceId: "ws-1",
    worktreePath: null,
    executionRootKey: "",
    summary: {
      available: true,
      reason: null,
      repoRoot: "/repo",
      workspacePrefix: null,
      currentBranch: overrides?.branch ?? "feat/push",
      detachedHead: overrides?.detachedHead ?? false,
      headOid: "abcdef1234567890abcdef1234567890abcdef12",
      upstreamBranch: "origin/feat/push",
      aheadCount: overrides?.aheadCount ?? 2,
      behindCount: 0,
      defaultBranch:
        overrides?.defaultBranch !== undefined
          ? overrides.defaultBranch
          : "main",
      remotes: overrides?.remotes ?? ["origin", "upstream"],
      dirty: staged.length > 0,
      unstagedCount: 0,
      stagedCount: staged.length,
      conflictedCount: 0,
      totalAdditions: staged.reduce((sum, item) => sum + item.additions, 0),
      totalDeletions: staged.reduce((sum, item) => sum + item.deletions, 0),
      userName: "Pamu Dev",
      userEmail: "dev@pamu.local",
      operationInProgress: null,
      preparedCommitMessage: null,
      headCommitMessage: null,
    },
    staged,
    unstaged: [],
  };
}

// Creates a customizable GitPushPreview fixture.
function makePreview(overrides: Partial<GitPushPreview> = {}): GitPushPreview {
  return {
    available: true,
    failureKind: null,
    message: null,
    localBranch: "feat/push",
    remoteName: "origin",
    remoteUrl: "https://github.com/Buktal/pamu.git",
    targetBranch: "feat/push",
    upstreamBranch: "origin/feat/push",
    setUpstream: false,
    isDefaultBranch: false,
    defaultBranch: "main",
    availableRemotes: ["origin", "upstream"],
    aheadCount: 2,
    behindCount: 0,
    commits: [
      {
        oid: "1111111111111111111111111111111111111111",
        shortOid: "1111111",
        subject: "feat: add push dialog",
        authorName: "Pamu Dev",
        authoredAt: 1700000000,
      },
    ],
    commitsTruncated: false,
    dirty: false,
    forgeKind: "github",
    ...overrides,
  };
}

// Installs combined Git status and push workflow agent transport overrides.
function installPushTestTransport(
  getStatus: () => GitStatusSnapshot,
  overrides: Partial<AgentTransport>,
) {
  return installTestTransports({
    agent: {
      getGitStatus: async () => getStatus(),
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
      stageGitFiles: async () => getStatus(),
      unstageGitFiles: async () => getStatus(),
      ...overrides,
    },
  });
}

afterEach(() => {
  resetTestTransports();
});

describe("gitWorkflowStore remote push & Commit & Push flows", () => {
  test("opens push dialog, switches remotes with preview refetch, enforces default-branch confirmation, and completes push", async () => {
    const previewRequests: GitPushPreviewRequest[] = [];
    const pushRequests: GitPushBranchRequest[] = [];
    const toast = createToastCapture();
    let currentSnapshot = makeSnapshot({ branch: "main", aheadCount: 1 });

    installPushTestTransport(() => currentSnapshot, {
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
      commitGitChanges: async () => {
        throw new Error("not used");
      },
      previewGitPush: async (request) => {
        previewRequests.push(request);
        const remote = request.remoteOverride ?? "origin";
        return makePreview({
          localBranch: "main",
          targetBranch: "main",
          remoteName: remote,
          remoteUrl: `https://github.com/Buktal/${remote}.git`,
          isDefaultBranch: true,
          defaultBranch: "main",
          aheadCount: 1,
        });
      },
      pushGitBranch: async (request): Promise<GitPushBranchResult> => {
        pushRequests.push(request);
        currentSnapshot = makeSnapshot({ branch: "main", aheadCount: 0 });
        return {
          ok: true,
          operationId: request.operationId ?? "op-1",
          failureKind: null,
          remoteName: request.remoteName ?? "origin",
          remoteUrl: "https://github.com/Buktal/upstream.git",
          localBranch: request.expectedBranch,
          targetBranch: request.expectedBranch,
          upstreamBranch: `${request.remoteName ?? "origin"}/${request.expectedBranch}`,
          setUpstream: request.setUpstream,
          outputExcerpt: null,
          outputTruncated: false,
          message: null,
          summary: currentSnapshot.summary,
        };
      },
      cancelGitPush: async () => true,
    });

    const gitStore = createWorkspaceGitStore();
    const workflowStore = createGitWorkflowStore(gitStore);
    try {
      await gitStore.getState().bindExecutionRoot(mainRoot("ws-1"));

      await workflowStore.getState().openPushDialog();
      expect(workflowStore.getState().pushDialogOpen).toBe(true);
      expect(workflowStore.getState().pushPreview?.remoteName).toBe("origin");
      expect(previewRequests).toHaveLength(1);

      // Switching remote refetches preview and resets default-branch confirmation.
      workflowStore.getState().setConfirmDefaultBranch(true);
      await workflowStore.getState().selectPushRemote("upstream");
      expect(previewRequests).toHaveLength(2);
      expect(previewRequests[1]?.remoteOverride).toBe("upstream");
      expect(workflowStore.getState().selectedRemote).toBe("upstream");
      expect(workflowStore.getState().confirmDefaultBranch).toBe(false);

      // Default branch push is blocked until confirmation checkbox is checked.
      expect(await workflowStore.getState().submitPush()).toBe(false);
      expect(pushRequests).toHaveLength(0);

      // After checking default-branch confirmation, push proceeds and preserves open dialog with result for PR handoff.
      workflowStore.getState().setConfirmDefaultBranch(true);
      expect(await workflowStore.getState().submitPush()).toBe(true);
      expect(pushRequests).toHaveLength(1);
      expect(pushRequests[0]?.remoteName).toBe("upstream");
      expect(pushRequests[0]?.confirmDefaultBranch).toBe(true);
      expect(workflowStore.getState().pushResult?.ok).toBe(true);
      expect(workflowStore.getState().pushDialogOpen).toBe(true);
      expect(toast.latestNotice()).toBe(
        i18n.t("git.pushSuccessNotice", { branch: "main", remote: "upstream" }),
      );
    } finally {
      toast.dispose();
    }
  });

  test("allows backgrounding push dialog while pushing, reopens live progress, cancels active operationId, and notifies on background failure", async () => {
    const cancelledIds: string[] = [];
    const deferredPush: {
      resolve: ((result: GitPushBranchResult) => void) | null;
    } = { resolve: null };
    const snapshot = makeSnapshot();
    const toast = createToastCapture();

    installPushTestTransport(() => snapshot, {
      listGitBranches: async () => ({
        available: true,
        reason: null,
        currentBranch: "feat/push",
        detachedHead: false,
        branches: [],
      }),
      switchGitBranch: async () => {
        throw new Error("not used");
      },
      createGitBranch: async () => {
        throw new Error("not used");
      },
      commitGitChanges: async () => {
        throw new Error("not used");
      },
      previewGitPush: async () => makePreview(),
      pushGitBranch: async () =>
        await new Promise<GitPushBranchResult>((resolve) => {
          deferredPush.resolve = resolve;
        }),
      cancelGitPush: async (operationId) => {
        cancelledIds.push(operationId);
        return true;
      },
    });

    const gitStore = createWorkspaceGitStore();
    const workflowStore = createGitWorkflowStore(gitStore);
    await gitStore.getState().bindExecutionRoot(mainRoot("ws-1"));

    try {
      await workflowStore.getState().openPushDialog();
      const pendingPush = workflowStore.getState().submitPush();
      expect(workflowStore.getState().pushing).toBe(true);
      const activeOpId = workflowStore.getState().activePushOperationId;
      expect(activeOpId).toBeTruthy();

      // Closing the modal hides it into background without aborting or wiping the active push.
      workflowStore.getState().closePushDialog();
      expect(workflowStore.getState().pushDialogOpen).toBe(false);
      expect(workflowStore.getState().pushing).toBe(true);
      expect(workflowStore.getState().activePushOperationId).toBe(activeOpId);

      // Re-opening brings back the live in-flight modal, and backgrounding again keeps it running.
      await workflowStore.getState().openPushDialog();
      expect(workflowStore.getState().pushDialogOpen).toBe(true);
      expect(workflowStore.getState().activePushOperationId).toBe(activeOpId);
      workflowStore.getState().closePushDialog();
      expect(workflowStore.getState().pushDialogOpen).toBe(false);

      // Cancelling invokes cancelGitPush with the active operationId even while backgrounded.
      const cancelOk = await workflowStore.getState().cancelActivePush();
      expect(cancelOk).toBe(true);
      expect(cancelledIds).toEqual([activeOpId as string]);

      // Settle push with structured non_fast_forward failure while backgrounded -> failure stored and toast emitted.
      deferredPush.resolve?.({
        ok: false,
        operationId: activeOpId as string,
        failureKind: "non_fast_forward",
        remoteName: "origin",
        remoteUrl: "https://github.com/Buktal/pamu.git",
        localBranch: "feat/push",
        targetBranch: "feat/push",
        upstreamBranch: "origin/feat/push",
        setUpstream: false,
        outputExcerpt: "! [rejected] feat/push -> feat/push (non-fast-forward)",
        outputTruncated: false,
        message: "Remote contains work you do not have locally",
        summary: snapshot.summary,
      });
      expect(await pendingPush).toBe(false);
      expect(workflowStore.getState().pushing).toBe(false);
      expect(workflowStore.getState().pushFailure?.kind).toBe(
        "non_fast_forward",
      );
      expect(workflowStore.getState().pushFailure?.outputExcerpt).toContain(
        "non-fast-forward",
      );
      expect(toast.latestError()).toBeTruthy();
    } finally {
      toast.dispose();
    }

    // Now closing is permitted.
    workflowStore.getState().closePushDialog();
    expect(workflowStore.getState().pushDialogOpen).toBe(false);
  });

  test("emits completion and failure toasts when a backgrounded push settles after switching execution roots without mutating the new root", async () => {
    const deferred: {
      resolve: ((result: GitPushBranchResult) => void) | null;
      reject: ((error: Error) => void) | null;
    } = { resolve: null, reject: null };
    const snapshot = makeSnapshot();
    const toast = createToastCapture();

    installPushTestTransport(() => snapshot, {
      listGitBranches: async () => ({
        available: true,
        reason: null,
        currentBranch: "feat/push",
        detachedHead: false,
        branches: [],
      }),
      switchGitBranch: async () => {
        throw new Error("not used");
      },
      createGitBranch: async () => {
        throw new Error("not used");
      },
      commitGitChanges: async () => {
        throw new Error("not used");
      },
      previewGitPush: async () => makePreview(),
      pushGitBranch: () =>
        new Promise<GitPushBranchResult>((resolve, reject) => {
          deferred.resolve = resolve;
          deferred.reject = reject;
        }),
      cancelGitPush: async () => true,
    });

    const gitStore = createWorkspaceGitStore();
    const workflowStore = createGitWorkflowStore(gitStore);

    const switchRoot = async (workspaceId: string) => {
      const target = mainRoot(workspaceId);
      await gitStore.getState().bindExecutionRoot(target);
      workflowStore.getState().syncWorkspaceGitSnapshot({
        workspaceId: target.workspaceId,
        worktreePath: target.worktreePath,
        rootKey: target.rootKey,
        revision: gitStore.getState().revision,
        currentBranch: "feat/push",
      });
    };

    try {
      // 1. Success settling after workspace switch emits success toast without mutating new root's store.
      await switchRoot("ws-a");
      await workflowStore.getState().openPushDialog();
      const pendingOk = workflowStore.getState().submitPush();
      workflowStore.getState().closePushDialog();
      await switchRoot("ws-b");
      deferred.resolve?.({
        ok: true,
        operationId: "op-ok",
        failureKind: null,
        remoteName: "origin",
        remoteUrl: "https://github.com/Buktal/pamu.git",
        localBranch: "feat/push",
        targetBranch: "feat/push",
        upstreamBranch: "origin/feat/push",
        setUpstream: false,
        outputExcerpt: null,
        outputTruncated: false,
        message: null,
        summary: snapshot.summary,
      });
      expect(await pendingOk).toBe(true);
      expect(toast.latestNotice()).toBe(
        i18n.t("git.pushSuccessNotice", {
          branch: "feat/push",
          remote: "origin",
        }),
      );
      expect(workflowStore.getState().pushResult).toBeNull();
      expect(workflowStore.getState().pushFailure).toBeNull();

      // 2. Structured failure settling after workspace switch emits error toast without mutating new root's store.
      await workflowStore.getState().openPushDialog();
      const pendingFail = workflowStore.getState().submitPush();
      workflowStore.getState().closePushDialog();
      await switchRoot("ws-c");
      deferred.resolve?.({
        ok: false,
        operationId: "op-fail",
        failureKind: "non_fast_forward",
        remoteName: "origin",
        remoteUrl: "https://github.com/Buktal/pamu.git",
        localBranch: "feat/push",
        targetBranch: "feat/push",
        upstreamBranch: "origin/feat/push",
        setUpstream: false,
        outputExcerpt: "non-fast-forward",
        outputTruncated: false,
        message: "Remote diverged",
        summary: snapshot.summary,
      });
      expect(await pendingFail).toBe(false);
      expect(toast.latestError()).toContain("Remote diverged");
      expect(workflowStore.getState().pushFailure).toBeNull();

      // 3. Thrown error settling after workspace switch emits error toast without mutating new root's store.
      await workflowStore.getState().openPushDialog();
      const pendingThrow = workflowStore.getState().submitPush();
      workflowStore.getState().closePushDialog();
      await switchRoot("ws-d");
      deferred.reject?.(new Error("SSH connection reset"));
      expect(await pendingThrow).toBe(false);
      expect(toast.latestError()).toContain("SSH connection reset");
      expect(workflowStore.getState().pushFailure).toBeNull();
    } finally {
      toast.dispose();
    }
  });

  test("Commit & Push redirects default branch commits to GitPushDialog without bypassing confirmation", async () => {
    let committed = false;
    let pushCalls = 0;

    const pushCallsArgs: Array<{ confirmDefaultBranch?: boolean }> = [];
    installPushTestTransport(
      () =>
        makeSnapshot({
          branch: "main",
          defaultBranch: "main",
          staged: committed ? [] : [makeEntry("src/main.ts")],
          aheadCount: committed ? 1 : 0,
        }),
      {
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
        commitGitChanges: async () => {
          committed = true;
          return {
            commitOid: "1234567890abcdef1234567890abcdef12345678",
            branch: "main",
            summary: makeSnapshot({
              branch: "main",
              defaultBranch: "main",
              aheadCount: 1,
            }).summary,
          };
        },
        previewGitPush: async () =>
          makePreview({
            localBranch: "main",
            targetBranch: "main",
            isDefaultBranch: true,
            defaultBranch: "main",
            aheadCount: 1,
          }),
        pushGitBranch: async (req) => {
          pushCalls += 1;
          pushCallsArgs.push({
            confirmDefaultBranch: req.confirmDefaultBranch,
          });
          return {
            ok: true,
            operationId: req.operationId ?? "push-op-1",
            cancelled: false,
            failureKind: null,
            remoteName: "origin",
            remoteUrl: "https://github.com/org/repo.git",
            localBranch: "main",
            targetBranch: "main",
            upstreamBranch: "origin/main",
            setUpstream: false,
            outputExcerpt: null,
            outputTruncated: false,
            message: null,
            summary: makeSnapshot({
              branch: "main",
              defaultBranch: "main",
              aheadCount: 0,
            }).summary,
          };
        },
        cancelGitPush: async () => true,
      },
    );

    const gitStore = createWorkspaceGitStore();
    const workflowStore = createGitWorkflowStore(gitStore);
    await gitStore.getState().bindExecutionRoot(mainRoot("ws-1"));

    // (a) Blocks when default branch is known locally and inline confirmation is unchecked.
    workflowStore.getState().openCommitDialog();
    workflowStore.getState().setCommitMessage("chore: release prep");
    const blocked = await workflowStore.getState().submitCommitAndPush();
    expect(blocked).toBe(false);
    expect(committed).toBe(false);
    expect(pushCalls).toBe(0);
    expect(workflowStore.getState().commitErrorKey).toBe(
      "git.commitAndPushDisabledDefaultBranch",
    );

    // (b) Commits and pushes directly once inline default-branch confirmation is checked.
    workflowStore.getState().setCommitConfirmDefaultBranch(true);
    const confirmedOk = await workflowStore.getState().submitCommitAndPush();
    expect(confirmedOk).toBe(true);
    expect(committed).toBe(true);
    expect(pushCalls).toBe(1);
    expect(pushCallsArgs[0]?.confirmDefaultBranch).toBe(true);
    expect(workflowStore.getState().commitDialogOpen).toBe(false);
    expect(workflowStore.getState().pushDialogOpen).toBe(false);
    expect(workflowStore.getState().commitConfirmDefaultBranch).toBe(false);

    // (c) Safety fallback: unknown local defaultBranch still redirects to GitPushDialog.
    committed = false;
    pushCalls = 0;
    installPushTestTransport(
      () =>
        makeSnapshot({
          branch: "main",
          defaultBranch: null,
          staged: committed ? [] : [makeEntry("src/main.ts")],
          aheadCount: committed ? 1 : 0,
        }),
      {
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
        commitGitChanges: async () => {
          committed = true;
          return {
            commitOid: "abcdef1234567890abcdef1234567890abcdef12",
            branch: "main",
            summary: makeSnapshot({
              branch: "main",
              defaultBranch: null,
              aheadCount: 1,
            }).summary,
          };
        },
        previewGitPush: async () =>
          makePreview({
            localBranch: "main",
            targetBranch: "main",
            isDefaultBranch: true,
            defaultBranch: "main",
            aheadCount: 1,
          }),
        pushGitBranch: async () => {
          pushCalls += 1;
          throw new Error("should redirect to GitPushDialog");
        },
        cancelGitPush: async () => true,
      },
    );
    await gitStore.getState().bindExecutionRoot(mainRoot("ws-1"));
    workflowStore.getState().openCommitDialog();
    workflowStore.getState().setCommitMessage("chore: unknown default");
    const redirected = await workflowStore.getState().submitCommitAndPush();
    expect(redirected).toBe(true);
    expect(pushCalls).toBe(0);
    expect(workflowStore.getState().commitDialogOpen).toBe(false);
    expect(workflowStore.getState().pushDialogOpen).toBe(true);
    expect(workflowStore.getState().pushPreview?.isDefaultBranch).toBe(true);
    expect(workflowStore.getState().confirmDefaultBranch).toBe(false);
  });

  test("Commit & Push preserves partial-success state when commit succeeds and push fails, then retries push without re-committing", async () => {
    const commitCalls: GitCommitRequest[] = [];
    let pushAttempt = 0;
    let committed = false;

    installPushTestTransport(
      () =>
        makeSnapshot({
          branch: "feat/push",
          staged: committed ? [] : [makeEntry("src/feature.ts")],
          aheadCount: committed ? 1 : 0,
        }),
      {
        listGitBranches: async () => ({
          available: true,
          reason: null,
          currentBranch: "feat/push",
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
          commitCalls.push(request);
          committed = true;
          return {
            commitOid: "deadbeef1234567890abcdef1234567890abcdef",
            branch: "feat/push",
            summary: makeSnapshot({ branch: "feat/push", aheadCount: 1 })
              .summary,
          };
        },
        previewGitPush: async () =>
          makePreview({
            localBranch: "feat/push",
            targetBranch: "feat/push",
            isDefaultBranch: false,
            aheadCount: 1,
          }),
        pushGitBranch: async (request) => {
          pushAttempt += 1;
          if (pushAttempt === 1) {
            throw createCommandFailure(
              "git_push_auth_failed",
              "Authentication failed",
              "err-auth-42",
            );
          }
          return {
            ok: true,
            operationId: request.operationId ?? "op-retry",
            failureKind: null,
            remoteName: "origin",
            remoteUrl: "https://github.com/Buktal/pamu.git",
            localBranch: "feat/push",
            targetBranch: "feat/push",
            upstreamBranch: "origin/feat/push",
            setUpstream: false,
            outputExcerpt: null,
            outputTruncated: false,
            message: null,
            summary: makeSnapshot({ branch: "feat/push", aheadCount: 0 })
              .summary,
          };
        },
        cancelGitPush: async () => true,
      },
    );

    const gitStore = createWorkspaceGitStore();
    const workflowStore = createGitWorkflowStore(gitStore);
    await gitStore.getState().bindExecutionRoot(mainRoot("ws-1"));

    workflowStore.getState().openCommitDialog();
    workflowStore.getState().setCommitMessage("feat: wire remote push");
    const firstResult = await workflowStore.getState().submitCommitAndPush();

    expect(firstResult).toBe(false);
    expect(commitCalls).toHaveLength(1);
    expect(workflowStore.getState().commitDialogOpen).toBe(true);
    expect(workflowStore.getState().commitMessageDraft).toBe("");
    const partial = workflowStore.getState().commitPushPartial;
    expect(partial?.commitOid).toBe("deadbeef1234567890abcdef1234567890abcdef");
    expect(partial?.shortOid).toBe("deadbee");
    expect(partial?.branchName).toBe("feat/push");
    expect(partial?.failure.kind).toBe("auth_failed");
    expect(partial?.failure.errorId).toBe("err-auth-42");
    expect(partial?.failure.message).toBe(
      i18n.t("errors.codes.git_push_auth_failed"),
    );
    expect(partial?.failure.message).not.toContain("err-auth-42");
    const formattedDetails = formatPushFailureDetails(partial?.failure ?? null);
    expect(formattedDetails).toContain("Pamu Error ID: err-auth-42");

    // Retrying push from the partial-success banner MUST NOT re-commit.
    const retryResult = await workflowStore.getState().retryCommitPush();
    expect(retryResult).toBe(true);
    expect(commitCalls).toHaveLength(1);
    expect(pushAttempt).toBe(2);
    expect(workflowStore.getState().commitDialogOpen).toBe(false);
    expect(workflowStore.getState().commitPushPartial).toBeNull();
  });

  test("shouldShowComposerGitPill stays visible for dirty trees, clean ahead > 0, and open/draft PRs only", () => {
    expect(shouldShowComposerGitPill(null)).toBe(false);
    expect(
      shouldShowComposerGitPill(makeSnapshot({ aheadCount: 0, staged: [] })),
    ).toBe(false);
    expect(
      shouldShowComposerGitPill(
        makeSnapshot({ aheadCount: 0, staged: [makeEntry("a.ts")] }),
      ),
    ).toBe(true);
    expect(
      shouldShowComposerGitPill(makeSnapshot({ aheadCount: 2, staged: [] })),
    ).toBe(true);
    expect(
      shouldShowComposerGitPill(makeSnapshot({ aheadCount: 0, staged: [] }), {
        forgeKind: "github",
        host: "github.com",
        repositoryKey: "Buktal/pamu",
        number: 113,
        url: "https://github.com/Buktal/pamu/pull/113",
        title: "feat: remote push UI",
        state: "open",
        isDraft: false,
        headBranch: "feat/push",
        headOwner: null,
        baseBranch: "main",
        authorLogin: "Buktal",
        reviewDecision: "review_required",
        reviewers: [],
        checksState: "pending",
        checks: [],
        mergeability: "mergeable",
        mergeStateStatus: "CLEAN",
        additions: 10,
        deletions: 2,
        changedFiles: 1,
        updatedAt: "2026-12-03T10:00:00Z",
        fetchedAt: 1700000000,
      }),
    ).toBe(true);
    expect(
      shouldShowComposerGitPill(makeSnapshot({ aheadCount: 0, staged: [] }), {
        forgeKind: "github",
        host: "github.com",
        repositoryKey: "Buktal/pamu",
        number: 99,
        url: "https://github.com/Buktal/pamu/pull/99",
        title: "old merged pr",
        state: "merged",
        isDraft: false,
        headBranch: "feat/push",
        headOwner: null,
        baseBranch: "main",
        authorLogin: "Buktal",
        reviewDecision: "approved",
        reviewers: [],
        checksState: "passing",
        checks: [],
        mergeability: "unknown",
        mergeStateStatus: null,
        additions: 10,
        deletions: 2,
        changedFiles: 1,
        updatedAt: "2026-12-03T10:00:00Z",
        fetchedAt: 1700000000,
      }),
    ).toBe(false);
  });
});
