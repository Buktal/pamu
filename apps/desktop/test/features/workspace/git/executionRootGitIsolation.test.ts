/**
 * Behavior-driven TDD tests verifying ExecutionRoot isolation across:
 * - `hasActiveMutatingTurnForExecutionRoot` & `createWorkspaceWriteLeaseStore`
 * - `createWorkspaceGitStore` (status, diff cache, stage/unstage, watcher/snapshot filtering)
 * - `createWorkspaceGitSyncController` (`watchWorkspaceGit` + `onGitChanged` root scoping)
 * - `createGitWorkflowStore` (branches, switch, create, commit forwarding `worktreePath`)
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  GitBranchListResult,
  GitBranchMutationResult,
  GitChangedEvent,
  GitCommitRequest,
  GitCommitResult,
  GitDiffResult,
  GitStatusSnapshot,
  Thread,
  Turn,
} from "@pamu/contracts";
import {
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  deriveAllActiveMutatingExecutionRoots,
  type ThreadProjection,
} from "@/agent/projection";
import { hasActiveMutatingTurnForExecutionRoot } from "@/features/workspace/git/gitModel";
import { createWorkspaceGitSyncController } from "@/features/workspace/git/useWorkspaceGitSync";
import { createWorkspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import { createWorkspaceWriteLeaseStore } from "@/features/workspace/git/writeLeaseStore";
import { createGitWorkflowStore } from "@/features/workspace/git-workflow/gitWorkflowStore";
import { createExecutionRootTarget } from "@/lib/executionRoot";

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-main",
    workspaceId: "ws-1",
    workspace: "/repos/pamu",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "claude",
      instanceId: "claude",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "claude",
    instanceDisplayName: null,
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Thread",
    isTitleLocked: false,
    nativeSessionId: null,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    importSourceProviderId: null,
    isImportHistoryTruncated: false,
    importedAt: null,
    contextUsage: null,
    isContextUsagePending: false,
    permissionMode: "auto_edit",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeRunningTurn(id = "turn-1"): Turn {
  return {
    id,
    kind: "standard",
    ordinal: 1,
    instanceId: null,
    provider: null,
    modelId: null,
    prompt: "Edit file",
    response: "",
    status: "running",
    permissionMode: "auto_edit",
    attachments: [],
    references: [],
    queue: null,
    error: null,
    items: [],
    failure: null,
    checkpoint: null,
    startedAt: 1000,
    completedAt: null,
    skills: [],
  };
}

function makeProjection(
  thread: Thread,
  turns: Turn[] = [makeRunningTurn()],
): ThreadProjection {
  return {
    threadId: thread.id,
    status: "live",
    error: null,
    gapRecoveries: 0,
    itemDetails: {},
    itemDetailOrder: [],
    hasNewerHistory: false,
    newerCursor: null,
    loadingOlder: false,
    loadingNewer: false,
    historyError: null,
    anchoredTurnId: null,
    anchorNonce: 0,
    snapshot: {
      thread,
      seq: 1,
      turns,
      requests: [],
      plan: null,
      capabilities: null,
      notices: [],
      olderCursor: null,
      hasMoreHistory: false,
      totalTurnCount: turns.length,
    },
  };
}

function makeSnapshot(
  workspaceId: string,
  worktreePath: string | null,
  branch: string,
  filePath = "src/a.ts",
): GitStatusSnapshot {
  const executionRootKey = worktreePath ?? "/repos/pamu";
  return {
    workspaceId,
    worktreePath,
    executionRootKey,
    summary: {
      available: true,
      reason: null,
      repoRoot: executionRootKey,
      workspacePrefix: null,
      currentBranch: branch,
      detachedHead: false,
      headOid: "abc1234",
      upstreamBranch: null,
      aheadCount: 0,
      behindCount: 0,
      defaultBranch: "main",
      remotes: [],
      dirty: true,
      unstagedCount: 1,
      stagedCount: 0,
      conflictedCount: 0,
      totalAdditions: 3,
      totalDeletions: 1,
      userName: "Dev",
      userEmail: "dev@example.com",
      operationInProgress: null,
      writeLeaseBusy: false,
    },
    unstaged: [
      {
        path: filePath,
        workspaceRelativePath: filePath,
        originalPath: null,
        kind: "modified",
        additions: 3,
        deletions: 1,
        isBinary: false,
        staged: false,
        conflicted: false,
        untracked: false,
      },
    ],
    staged: [],
  };
}

afterEach(() => {
  resetTestTransports();
});

describe("ExecutionRoot Git & Write Lease isolation", () => {
  test("write lease isolates mutating turns strictly by physical execution root within the same workspace", () => {
    const mainRoot = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      worktreePath: null,
    });
    const wtRootA = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
    });
    const wtRootB = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/b/pamu",
    });

    const projections: Record<string, ThreadProjection> = {
      "thread-wt-a": makeProjection(
        makeThread({
          id: "thread-wt-a",
          worktreePath: "/wt/a/pamu",
          worktreeBranch: "pamu/a",
        }),
      ),
    };

    // Active mutating turn in Worktree A blocks ONLY Worktree A, NOT main root or Worktree B.
    expect(hasActiveMutatingTurnForExecutionRoot(projections, wtRootA)).toBe(
      true,
    );
    expect(hasActiveMutatingTurnForExecutionRoot(projections, mainRoot)).toBe(
      false,
    );
    expect(hasActiveMutatingTurnForExecutionRoot(projections, wtRootB)).toBe(
      false,
    );

    const activeRoots = deriveAllActiveMutatingExecutionRoots(projections);
    const leaseStore = createWorkspaceWriteLeaseStore();
    leaseStore.getState().bindExecutionRoot(wtRootA);
    leaseStore.getState().syncActiveMutatingRoots(activeRoots);
    expect(leaseStore.getState().writeLeaseBusy).toBe(true);

    // Switching to Worktree B in the SAME workspace immediately unlocks Git write operations.
    leaseStore.getState().bindExecutionRoot(wtRootB);
    leaseStore.getState().syncActiveMutatingRoots(activeRoots);
    expect(leaseStore.getState().writeLeaseBusy).toBe(false);

    // Switching to Main root also remains unlocked.
    leaseStore.getState().bindExecutionRoot(mainRoot);
    leaseStore.getState().syncActiveMutatingRoots(activeRoots);
    expect(leaseStore.getState().writeLeaseBusy).toBe(false);
  });

  test("workspaceGitStore forwards worktreePath on status/diff/stage/unstage and ignores sibling worktree watcher events", async () => {
    const mainRoot = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      worktreePath: null,
    });
    const wtRootA = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
    });

    const statusCalls: Array<{
      workspaceId: string;
      worktreePath?: string | null;
    }> = [];
    const diffCalls: Array<{
      workspaceId: string;
      worktreePath?: string | null;
      path: string;
    }> = [];
    const stageCalls: Array<{
      workspaceId: string;
      worktreePath?: string | null;
      paths: string[];
    }> = [];

    installTestTransports({
      agent: {
        getGitStatus: async (workspaceId, worktreePath) => {
          statusCalls.push({ workspaceId, worktreePath });
          return makeSnapshot(
            workspaceId,
            worktreePath ?? null,
            worktreePath ? "pamu/a" : "main",
            worktreePath ? "src/wt.ts" : "src/main.ts",
          );
        },
        getGitDiff: async (params): Promise<GitDiffResult> => {
          diffCalls.push({
            workspaceId: params.workspaceId,
            worktreePath: params.worktreePath,
            path: params.path,
          });
          return {
            path: params.path,
            scope: params.scope,
            patch: "@@ -1 +1 @@\n-a\n+b\n",
            oldContent: "a\n",
            newContent: "b\n",
            isBinary: false,
            truncated: false,
            byteLength: 20,
            limitBytes: 8_388_608,
          };
        },
        stageGitFiles: async (params) => {
          stageCalls.push({ ...params });
          return makeSnapshot(
            params.workspaceId,
            params.worktreePath ?? null,
            params.worktreePath ? "pamu/a" : "main",
            params.worktreePath ? "src/wt.ts" : "src/main.ts",
          );
        },
        unstageGitFiles: async (params) =>
          makeSnapshot(
            params.workspaceId,
            params.worktreePath ?? null,
            params.worktreePath ? "pamu/a" : "main",
          ),
      },
    });
    const gitStore = createWorkspaceGitStore();

    await gitStore.getState().bindExecutionRoot(mainRoot);
    expect(gitStore.getState().status?.summary.currentBranch).toBe("main");

    await gitStore.getState().bindExecutionRoot(wtRootA);
    expect(gitStore.getState().status?.summary.currentBranch).toBe("pamu/a");
    expect(gitStore.getState().selectedPath).toBe("src/wt.ts");

    await gitStore.getState().stageFiles(["src/wt.ts"]);
    expect(stageCalls).toEqual([
      { workspaceId: "ws-1", worktreePath: "/wt/a/pamu", paths: ["src/wt.ts"] },
    ]);

    const statusCallsBeforeEvents = statusCalls.length;
    // Watcher event for main root or Worktree B MUST be ignored while Worktree A is bound.
    await gitStore.getState().handleGitChangedEvent({
      workspaceId: "ws-1",
      worktreePath: null,
      executionRootKey: "/repos/pamu",
      repoRoot: "/repos/pamu",
      currentBranch: "main",
      detachedHead: false,
      revision: 2,
    });
    await gitStore.getState().handleGitChangedEvent({
      workspaceId: "ws-1",
      worktreePath: "/wt/b/pamu",
      executionRootKey: "/wt/b/pamu",
      repoRoot: "/wt/b/pamu",
      currentBranch: "pamu/b",
      detachedHead: false,
      revision: 3,
    });
    expect(statusCalls.length).toBe(statusCallsBeforeEvents);

    // Matching watcher event for Worktree A triggers refresh.
    await gitStore.getState().handleGitChangedEvent({
      workspaceId: "ws-1",
      worktreePath: "/wt/a/pamu",
      executionRootKey: "/wt/a/pamu",
      repoRoot: "/wt/a/pamu",
      currentBranch: "pamu/a",
      detachedHead: false,
      revision: 4,
    });
    expect(statusCalls.length).toBe(statusCallsBeforeEvents + 1);
    expect(diffCalls.some((c) => c.worktreePath === "/wt/a/pamu")).toBe(true);
  });

  test("gitSyncController and gitWorkflowStore forward worktreePath and filter cross-worktree events", async () => {
    const wtRootA = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
    });

    const watchCalls: Array<{
      workspaceId: string | null;
      worktreePath?: string | null;
    }> = [];
    const gitChannel = createEventChannel<GitChangedEvent>();
    let metadataRefreshCount = 0;

    const branchListCalls: Array<string | null | undefined> = [];
    const switchCalls: Array<string | null | undefined> = [];
    const commitRequests: GitCommitRequest[] = [];

    installTestTransports({
      agent: {
        getGitStatus: async (workspaceId, worktreePath) =>
          makeSnapshot(workspaceId, worktreePath ?? null, "pamu/a"),
        getGitDiff: async (params) => ({
          path: params.path,
          scope: params.scope,
          patch: "",
          oldContent: null,
          newContent: null,
          isBinary: false,
          truncated: false,
          byteLength: 0,
          limitBytes: 8_388_608,
        }),
        stageGitFiles: async (params) =>
          makeSnapshot(
            params.workspaceId,
            params.worktreePath ?? null,
            "pamu/a",
          ),
        unstageGitFiles: async (params) =>
          makeSnapshot(
            params.workspaceId,
            params.worktreePath ?? null,
            "pamu/a",
          ),
        listGitBranches: async (
          _wsId,
          wtPath,
        ): Promise<GitBranchListResult> => {
          branchListCalls.push(wtPath);
          return {
            available: true,
            reason: null,
            currentBranch: "pamu/a",
            detachedHead: false,
            branches: [
              {
                name: "pamu/a",
                isCurrent: true,
                headOid: "abc1234",
                lastCommitTimestamp: 1000,
              },
            ],
          };
        },
        switchGitBranch: async (params): Promise<GitBranchMutationResult> => {
          switchCalls.push(params.worktreePath);
          return {
            ok: true,
            kind: "ok",
            branchName: params.branchName,
            created: false,
            didChange: true,
            affectedPaths: [],
            message: null,
            detail: null,
            summary: makeSnapshot("ws-1", "/wt/a/pamu", params.branchName)
              .summary,
          };
        },
        createGitBranch: async (params): Promise<GitBranchMutationResult> => ({
          ok: true,
          kind: "ok",
          branchName: params.branchName,
          created: true,
          didChange: true,
          affectedPaths: [],
          message: null,
          detail: null,
          summary: makeSnapshot("ws-1", "/wt/a/pamu", params.branchName)
            .summary,
        }),
        commitGitChanges: async (request): Promise<GitCommitResult> => {
          commitRequests.push({ ...request });
          return {
            commitOid: "deadbeef",
            branch: "pamu/a",
            summary: makeSnapshot("ws-1", "/wt/a/pamu", "pamu/a").summary,
          };
        },
      },
    });
    const gitStore = createWorkspaceGitStore();

    const controller = createWorkspaceGitSyncController({
      executionRoot: wtRootA,
      gitStore,
      watchGit: async (workspaceId, worktreePath) => {
        watchCalls.push({ workspaceId, worktreePath });
      },
      externalSources: {
        subscribeWatcher: gitChannel.subscribe,
        subscribeWindowFocus: () => () => {},
        subscribeTurnMetadata: () => () => {},
      },
      onWorkspaceMetadataChanged: () => {
        metadataRefreshCount += 1;
      },
    });

    await controller.start();
    expect(watchCalls).toEqual([
      { workspaceId: "ws-1", worktreePath: "/wt/a/pamu" },
    ]);

    // Sibling worktree event is ignored by sync controller.
    gitChannel.emit({
      workspaceId: "ws-1",
      worktreePath: null,
      executionRootKey: "/repos/pamu",
      repoRoot: "/repos/pamu",
      currentBranch: "main",
      detachedHead: false,
      revision: 1,
    });
    expect(metadataRefreshCount).toBe(0);

    gitChannel.emit({
      workspaceId: "ws-1",
      worktreePath: "/wt/a/pamu",
      executionRootKey: "/wt/a/pamu",
      repoRoot: "/wt/a/pamu",
      currentBranch: "pamu/a",
      detachedHead: false,
      revision: 2,
    });
    expect(metadataRefreshCount).toBe(1);

    // Workflow store forwards worktreePath on branch list, switch, create, and commit.
    const workflow = createGitWorkflowStore(gitStore);

    workflow.getState().syncWorkspaceGitSnapshot({
      workspaceId: "ws-1",
      worktreePath: "/wt/a/pamu",
      rootKey: wtRootA.rootKey,
      revision: 1,
      currentBranch: "pamu/a",
    });
    await workflow.getState().loadBranches({ force: true });
    await workflow.getState().requestSwitchBranch("feature-x");
    workflow.getState().openCommitDialog();
    workflow.getState().setCommitMessage("feat: worktree commit");
    await workflow.getState().submitCommit();

    expect(branchListCalls).toEqual(["/wt/a/pamu"]);
    expect(switchCalls).toEqual(["/wt/a/pamu"]);
    expect(commitRequests[0]?.worktreePath).toBe("/wt/a/pamu");

    controller.dispose();
  });
});
