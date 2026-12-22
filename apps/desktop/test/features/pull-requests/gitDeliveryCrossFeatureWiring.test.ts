/**
 * End-to-end frontend cross-feature wiring tests for Git remote delivery & PR review.
 * Exercises the complete UI state, event, and markup loop across:
 * `ComposerGitChangesPill` / `WorkspaceChangesToolbar` -> `GitCommitDialog` (Commit & Push +
 * commit-succeeded / push-failed continuation & retry) -> `GitPushDialog` (default-branch
 * confirmation gate + `non_fast_forward` retry + post-push Create PR handoff via
 * `OPEN_PULL_REQUEST_DIALOG_EVENT`) -> `GitPullRequestDialog` (existing open PR continuation +
 * Draft PR creation) -> `PullRequestStatusPopover` (review decision + grouped CI checks + clicking
 * a Linked Thread navigates via `useNavigationStore`) -> `ExitConfirmDialog` surfacing
 * `activeGitDeliveries`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ActiveGitDeliverySummary,
  BranchPullRequestStatus,
  CreatePullRequestRequest,
  GitChangeEntry,
  GitPushBranchRequest,
  GitPushBranchResult,
  GitPushPreview,
  GitStatusSnapshot,
  PreparePullRequestResult,
  PullRequestCheck,
  PullRequestLinkedThread,
  PullRequestSnapshot,
  RuntimeExitSummary,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { resetPullRequestStoreForTests } from "#test/support/resetPullRequestStore";
import { createExitSummary } from "#test/support/runtimeFixtures";
import { createToastCapture } from "#test/support/toastCapture";
import { installTestTransports } from "#test/support/transportHarness";
import { Dialog } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { countPendingExitBarrierItems } from "@/features/settings/storage/storageUtils";
import { ExitConfirmDialogBody } from "@/features/shell/lifecycle/ExitConfirmDialog";
import { WorkspaceChangesToolbar } from "@/features/workspace/changes/WorkspaceChangesToolbar";
import {
  ComposerGitChangesPillTrigger,
  ComposerGitChangesPopoverBody,
  GitCommitDialogBody,
  GitPushDialogBody,
  gitWorkflowStore,
  OPEN_PULL_REQUEST_DIALOG_EVENT,
  type OpenPullRequestDialogDetail,
  shouldShowComposerGitPill,
  workspaceGitStore,
} from "@/features/workspace/git";
import {
  GitPullRequestDialogBody,
  getExecutionRootPullRequestSlice,
  handleOpenPullRequestEvent,
  navigateToPullRequestLinkedThread,
  PullRequestStatusPopoverBody,
  pullRequestStore,
} from "@/features/workspace/pull-requests";
import i18n from "@/i18n";
import { createExecutionRootTarget } from "@/lib/executionRoot";
import { appToast, useLayoutStore, useNavigationStore } from "@/state";

const NOOP = () => {};
const WORKSPACE_ID = "ws-delivery-wiring";
const WORKSPACE_PATH = "/repos/pamu-delivery";
const THREAD_AUTHOR_ID = "thread-author-1";
const THREAD_PEER_ID = "thread-peer-2";

// Builds one GitChangeEntry fixture representing a staged or unstaged modification.
function makeChangeEntry(path: string, staged: boolean): GitChangeEntry {
  return {
    path,
    workspaceRelativePath: path,
    originalPath: null,
    kind: "modified",
    additions: 14,
    deletions: 3,
    isBinary: false,
    staged,
    conflicted: false,
    untracked: false,
  };
}

// Builds a deterministic GitStatusSnapshot for cross-feature delivery wiring assertions.
function makeGitStatus(overrides?: {
  branch?: string;
  upstreamBranch?: string | null;
  aheadCount?: number;
  defaultBranch?: string;
  staged?: GitChangeEntry[];
  unstaged?: GitChangeEntry[];
}): GitStatusSnapshot {
  const staged = overrides?.staged ?? [];
  const unstaged = overrides?.unstaged ?? [];
  const all = [...staged, ...unstaged];
  return {
    workspaceId: WORKSPACE_ID,
    worktreePath: null,
    executionRootKey: "",
    summary: {
      available: true,
      reason: null,
      repoRoot: WORKSPACE_PATH,
      workspacePrefix: null,
      currentBranch: overrides?.branch ?? "feat/delivery-wiring",
      detachedHead: false,
      headOid: "abc1234567890abcdef1234567890abcdef12345",
      upstreamBranch:
        overrides?.upstreamBranch !== undefined
          ? overrides.upstreamBranch
          : "origin/feat/delivery-wiring",
      aheadCount: overrides?.aheadCount ?? 0,
      behindCount: 0,
      defaultBranch: overrides?.defaultBranch ?? "main",
      remotes: ["origin"],
      dirty: all.length > 0,
      unstagedCount: unstaged.length,
      stagedCount: staged.length,
      conflictedCount: 0,
      totalAdditions: all.reduce((sum, item) => sum + item.additions, 0),
      totalDeletions: all.reduce((sum, item) => sum + item.deletions, 0),
      userName: "Pamu Dev",
      userEmail: "dev@pamu.local",
      operationInProgress: null,
      writeLeaseBusy: false,
    },
    staged,
    unstaged,
  };
}

// Builds a GitPushPreview fixture for push dialog wiring checks.
function makePushPreview(
  overrides: Partial<GitPushPreview> = {},
): GitPushPreview {
  return {
    available: true,
    failureKind: null,
    message: null,
    localBranch: "feat/delivery-wiring",
    remoteName: "origin",
    remoteUrl: "https://github.com/Buktal/pamu.git",
    targetBranch: "feat/delivery-wiring",
    upstreamBranch: "origin/feat/delivery-wiring",
    setUpstream: false,
    isDefaultBranch: false,
    defaultBranch: "main",
    availableRemotes: ["origin"],
    aheadCount: 1,
    behindCount: 0,
    commits: [
      {
        oid: "1111111111111111111111111111111111111111",
        shortOid: "1111111",
        subject: "feat: wire git delivery flow",
        authorName: "Pamu Dev",
        authoredAt: 1_700_000_100,
      },
    ],
    commitsTruncated: false,
    dirty: false,
    forgeKind: "github",
    ...overrides,
  };
}

// Builds a rich PullRequestSnapshot carrying review decisions and grouped CI checks.
function makePullRequest(
  overrides: Partial<PullRequestSnapshot> = {},
): PullRequestSnapshot {
  const checks: PullRequestCheck[] = [
    {
      name: "clippy-strict",
      workflowName: "CI",
      status: "failure",
      group: "attention",
      description: "Clippy check failed",
      detailsUrl: "https://github.com/Buktal/pamu/actions/runs/501",
      isRequired: true,
      startedAt: "2026-12-03T10:00:00Z",
      completedAt: "2026-12-03T10:02:00Z",
    },
    {
      name: "windows-build",
      workflowName: "Release",
      status: "in_progress",
      group: "running",
      description: "Compiling desktop bundle",
      detailsUrl: "https://github.com/Buktal/pamu/actions/runs/502",
      isRequired: false,
      startedAt: "2026-12-03T10:01:00Z",
      completedAt: null,
    },
    {
      name: "design-tokens",
      workflowName: "CI",
      status: "success",
      group: "completed",
      description: "Tokens verified",
      detailsUrl: "https://github.com/Buktal/pamu/actions/runs/503",
      isRequired: true,
      startedAt: "2026-12-03T10:00:00Z",
      completedAt: "2026-12-03T10:00:30Z",
    },
  ];
  return {
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    number: 115,
    url: "https://github.com/Buktal/pamu/pull/115",
    title: "feat: end-to-end remote delivery",
    state: "draft",
    isDraft: true,
    headBranch: "feat/delivery-wiring",
    baseBranch: "main",
    authorLogin: "Buktal",
    reviewDecision: "changes_requested",
    reviewers: [
      {
        login: "alice",
        name: "Alice",
        state: "approved",
        submittedAt: "2026-12-03T10:03:00Z",
      },
      {
        login: "bob",
        name: "Bob",
        state: "changes_requested",
        submittedAt: "2026-12-03T10:04:00Z",
      },
    ],
    checksState: "failing",
    checks,
    mergeability: "mergeable",
    mergeStateStatus: "BLOCKED",
    additions: 120,
    deletions: 18,
    changedFiles: 5,
    updatedAt: "2026-12-03T10:05:00Z",
    fetchedAt: 1_700_000_500_000,
    ...overrides,
  };
}

// Builds a PreparePullRequestResult fixture.
function makePrepareResult(
  overrides: Partial<PreparePullRequestResult> = {},
): PreparePullRequestResult {
  return {
    ready: true,
    unavailableReason: null,
    message: null,
    forgeKind: "github",
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    headBranch: "feat/delivery-wiring",
    defaultBaseBranch: "main",
    branchPushed: true,
    aheadCount: 0,
    behindCount: 0,
    headEqualsBase: false,
    existingPullRequest: null,
    suggestedTitle: "feat: wire git delivery flow",
    suggestedBody: "Automated cross-feature test body",
    compareUrl:
      "https://github.com/Buktal/pamu/compare/main...feat%2Fdelivery-wiring?expand=1",
    ghVersion: "2.67.0",
    ghAccount: "Buktal",
    ...overrides,
  };
}

// Renders a React element inside I18nextProvider, TooltipProvider, and optional Dialog wrapper.
async function renderMarkup(
  locale: "zh-CN" | "en-US",
  element: ReturnType<typeof createElement>,
  options?: { inDialog?: boolean },
): Promise<string> {
  await i18n.changeLanguage(locale);
  const wrapped = options?.inDialog
    ? createElement(Dialog, { open: true }, element)
    : element;
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(TooltipProvider, null, wrapped),
    ),
  );
}

// Extracts an opening `<button ...>` tag by `data-testid` for disabled-state assertions.
function extractButtonTag(html: string, testId: string): string {
  const match = html.match(
    new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`),
  );
  if (!match) {
    throw new Error(`Expected button with data-testid="${testId}"`);
  }
  return match[0];
}

// Synchronizes `gitWorkflowStore` and `pullRequestStore` from the current `workspaceGitStore` snapshot.
function syncStoresFromWorkspaceGit(threadId: string | null): void {
  const gitState = workspaceGitStore.getState();
  const summary = gitState.status?.summary ?? null;
  gitWorkflowStore.getState().syncWorkspaceGitSnapshot({
    workspaceId: gitState.workspaceId,
    worktreePath: gitState.worktreePath,
    rootKey: gitState.rootKey,
    revision: gitState.revision,
    currentBranch: summary?.currentBranch ?? null,
  });
  pullRequestStore.getState().syncExecutionRoot({
    workspaceId: gitState.workspaceId,
    worktreePath: gitState.worktreePath,
    rootKey: gitState.rootKey,
    branchName: summary?.currentBranch ?? null,
    threadId,
    gitAvailable: Boolean(summary?.available),
    hasRemotes: (summary?.remotes.length ?? 0) > 0,
    detachedHead: Boolean(summary?.detachedHead),
  });
}

afterEach(async () => {
  workspaceGitStore.getState().reset();
  gitWorkflowStore.getState().reset();
  resetPullRequestStoreForTests();
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

describe("Git remote delivery cross-feature wiring", () => {
  test("wires ComposerGitChangesPill & WorkspaceChangesToolbar -> GitCommitDialog Commit & Push partial-failure continuation -> retry push -> PR status handoff", async () => {
    const stagedFile = makeChangeEntry("src/delivery.ts", true);
    let currentGitStatus = makeGitStatus({
      branch: "feat/delivery-wiring",
      aheadCount: 0,
      staged: [stagedFile],
    });
    let commitCalls = 0;
    let pushCalls = 0;
    const notices: string[] = [];

    installTestTransports({
      agent: {
        getGitStatus: async () => currentGitStatus,
        commitGitChanges: async () => {
          commitCalls += 1;
          currentGitStatus = makeGitStatus({
            branch: "feat/delivery-wiring",
            aheadCount: 1,
            staged: [],
          });
          return {
            commitOid: "deadbeef1234567890abcdef1234567890abcdef",
            branch: "feat/delivery-wiring",
            summary: currentGitStatus.summary,
          };
        },
        previewGitPush: async () =>
          makePushPreview({
            aheadCount: currentGitStatus.summary.aheadCount,
          }),
        pushGitBranch: async (request): Promise<GitPushBranchResult> => {
          pushCalls += 1;
          if (pushCalls === 1) {
            return {
              ok: false,
              operationId: request.operationId ?? "op-commit-push-1",
              failureKind: "non_fast_forward",
              remoteName: "origin",
              remoteUrl: "https://github.com/Buktal/pamu.git",
              localBranch: request.expectedBranch,
              targetBranch: request.expectedBranch,
              upstreamBranch: "origin/feat/delivery-wiring",
              setUpstream: false,
              outputExcerpt: "! [rejected] non-fast-forward",
              outputTruncated: false,
              message: "Remote has newer commits (non-fast-forward)",
              summary: currentGitStatus.summary,
            };
          }
          currentGitStatus = makeGitStatus({
            branch: "feat/delivery-wiring",
            aheadCount: 0,
            staged: [],
          });
          return {
            ok: true,
            operationId: request.operationId ?? "op-commit-push-2",
            failureKind: null,
            remoteName: "origin",
            remoteUrl: "https://github.com/Buktal/pamu.git",
            localBranch: request.expectedBranch,
            targetBranch: request.expectedBranch,
            upstreamBranch: "origin/feat/delivery-wiring",
            setUpstream: false,
            outputExcerpt: null,
            outputTruncated: false,
            message: null,
            summary: currentGitStatus.summary,
          };
        },
      },
    });

    const target = createExecutionRootTarget({
      workspaceId: WORKSPACE_ID,
      workspacePath: WORKSPACE_PATH,
    });
    await workspaceGitStore.getState().bindExecutionRoot(target);
    syncStoresFromWorkspaceGit(THREAD_AUTHOR_ID);
    gitWorkflowStore.getState().setCallbacks({
      onSuccessNotice: (key) => notices.push(key),
    });

    // 1. Composer pill & toolbar reflect staged change before Commit & Push.
    expect(shouldShowComposerGitPill(currentGitStatus, null)).toBe(true);
    const initialToolbarHtml = await renderMarkup(
      "en-US",
      createElement(WorkspaceChangesToolbar, {
        activeSource: "staged",
        unstagedCount: 0,
        stagedCount: 1,
        visibleCount: 1,
        totalChangeCount: 1,
        aheadCount: 0,
        currentBranch: "feat/delivery-wiring",
        upstreamBranch: "origin/feat/delivery-wiring",
        remotes: ["origin"],
        hasRemotes: true,
        detachedHead: false,
        branchPullRequest: null,
        writeLeaseBusy: false,
        mutating: false,
        refreshing: false,
        displayedMutationError: null,
        onSourceChange: NOOP,
        onBatchStageAction: NOOP,
        onOpenCommitDialog: NOOP,
        onOpenPushDialog: NOOP,
        onOpenCreatePullRequest: NOOP,
        onManualRefresh: NOOP,
        onDismissMutationError: NOOP,
      }),
    );
    expect(initialToolbarHtml).toContain(
      'data-testid="git-changes-create-pr-trigger"',
    );

    // 2. GitCommitDialog executes Commit & Push -> commit succeeds, push fails with `non_fast_forward`,
    //    preserving the partial-success continuation state without re-committing.
    gitWorkflowStore.getState().openCommitDialog();
    gitWorkflowStore.getState().setCommitMessage("feat: ship delivery wiring");
    const firstAttempt = await gitWorkflowStore
      .getState()
      .submitCommitAndPush();
    expect(firstAttempt).toBe(false);
    expect(commitCalls).toBe(1);
    expect(pushCalls).toBe(1);

    const partialState = gitWorkflowStore.getState().commitPushPartial;
    expect(partialState).not.toBeNull();
    expect(partialState?.failure.kind).toBe("non_fast_forward");

    const partialDialogHtml = await renderMarkup(
      "en-US",
      createElement(GitCommitDialogBody, {
        status: workspaceGitStore.getState().status,
        platform: "windows",
        includeUnstaged: false,
        message: gitWorkflowStore.getState().commitMessageDraft,
        writeLeaseBusy: false,
        mutationPending: false,
        pushing: false,
        errorKey: null,
        errorDetail: null,
        commitPushPartial: partialState,
        onMessageChange: NOOP,
        onIncludeUnstagedChange: NOOP,
        onSubmit: NOOP,
        onSubmitAndPush: NOOP,
        onRetryCommitPush: NOOP,
        onOpenPushDialogFromPartial: NOOP,
        onCancel: NOOP,
      }),
      { inDialog: true },
    );
    expect(partialDialogHtml).toContain(
      'data-testid="git-commit-push-partial-banner"',
    );
    expect(partialDialogHtml).toContain(
      'data-testid="git-commit-partial-retry-push"',
    );

    // 3. Clean working tree with `aheadCount == 1` keeps ComposerGitChangesPill visible for push continuation.
    expect(shouldShowComposerGitPill(currentGitStatus, null)).toBe(true);
    const pillTriggerHtml = await renderMarkup(
      "en-US",
      createElement(ComposerGitChangesPillTrigger, {
        status: currentGitStatus,
        activeBranchPullRequest: null,
      }),
    );
    expect(pillTriggerHtml).toContain(
      'data-testid="composer-git-changes-pill"',
    );
    expect(pillTriggerHtml).toContain("1 commit(s) to push");

    const pillPopoverHtml = await renderMarkup(
      "en-US",
      createElement(ComposerGitChangesPopoverBody, {
        status: currentGitStatus,
        activeBranchPullRequest: null,
        writeLeaseBusy: false,
        onOpenFileDiff: NOOP,
        onViewAllChanges: NOOP,
        onOpenBranchView: NOOP,
        onOpenCommitDialog: NOOP,
        onOpenPushDialog: NOOP,
        onOpenPullRequest: NOOP,
      }),
    );
    expect(pillPopoverHtml).toContain('data-testid="composer-git-push-action"');
    expect(pillPopoverHtml).toContain('data-testid="composer-git-pr-action"');

    // 4. Retry push from Commit & Push partial-success state succeeds WITHOUT creating a second commit.
    const retryOk = await gitWorkflowStore.getState().retryCommitPush();
    expect(retryOk).toBe(true);
    expect(commitCalls).toBe(1);
    expect(pushCalls).toBe(2);
    expect(gitWorkflowStore.getState().commitPushPartial).toBeNull();
    expect(gitWorkflowStore.getState().commitDialogOpen).toBe(false);
    expect(workspaceGitStore.getState().status?.summary.aheadCount).toBe(0);
    expect(notices.length).toBeGreaterThanOrEqual(1);
  });

  test("wires GitPushDialog (default-branch confirm + non_fast_forward retry + post-push OPEN_PULL_REQUEST_DIALOG_EVENT handoff) -> GitPullRequestDialog (existing PR & Draft creation) -> PullRequestStatusPopover -> Linked Thread navigation", async () => {
    const pushRequests: GitPushBranchRequest[] = [];
    const createPrRequests: CreatePullRequestRequest[] = [];
    const createdPr = makePullRequest({
      number: 115,
      state: "draft",
      isDraft: true,
    });
    const linkedThreads: PullRequestLinkedThread[] = [
      {
        threadId: THREAD_AUTHOR_ID,
        workspaceId: WORKSPACE_ID,
        threadTitle: "Author Thread",
        archived: false,
        worktreePath: null,
        worktreeBranch: null,
        source: "created",
        linkedAt: 1_700_000_000,
        updatedAt: 1_700_000_300,
      },
      {
        threadId: THREAD_PEER_ID,
        workspaceId: WORKSPACE_ID,
        threadTitle: "Peer Review Thread",
        archived: false,
        worktreePath: "/worktrees/wt-115",
        worktreeBranch: "feat/delivery-wiring",
        source: "discovered",
        linkedAt: 1_700_000_100,
        updatedAt: 1_700_000_400,
      },
    ];

    let currentGitStatus = makeGitStatus({
      branch: "main",
      upstreamBranch: "origin/main",
      aheadCount: 1,
      defaultBranch: "main",
    });
    let currentPr: PullRequestSnapshot | null = null;
    let featurePushAttempt = 0;

    installTestTransports({
      agent: {
        getGitStatus: async () => currentGitStatus,
        previewGitPush: async () => {
          const isMain = currentGitStatus.summary.currentBranch === "main";
          return makePushPreview({
            localBranch: isMain ? "main" : "feat/delivery-wiring",
            targetBranch: isMain ? "main" : "feat/delivery-wiring",
            upstreamBranch: isMain
              ? "origin/main"
              : "origin/feat/delivery-wiring",
            isDefaultBranch: isMain,
            aheadCount: currentGitStatus.summary.aheadCount,
          });
        },
        pushGitBranch: async (request): Promise<GitPushBranchResult> => {
          pushRequests.push(request);
          if (request.expectedBranch === "main") {
            currentGitStatus = makeGitStatus({
              branch: "main",
              upstreamBranch: "origin/main",
              aheadCount: 0,
            });
            return {
              ok: true,
              operationId: request.operationId ?? "op-main-push",
              failureKind: null,
              remoteName: "origin",
              remoteUrl: "https://github.com/Buktal/pamu.git",
              localBranch: "main",
              targetBranch: "main",
              upstreamBranch: "origin/main",
              setUpstream: false,
              outputExcerpt: null,
              outputTruncated: false,
              message: null,
              summary: currentGitStatus.summary,
            };
          }
          featurePushAttempt += 1;
          if (featurePushAttempt === 1) {
            return {
              ok: false,
              operationId: request.operationId ?? "op-feat-nff",
              failureKind: "non_fast_forward",
              remoteName: "origin",
              remoteUrl: "https://github.com/Buktal/pamu.git",
              localBranch: "feat/delivery-wiring",
              targetBranch: "feat/delivery-wiring",
              upstreamBranch: "origin/feat/delivery-wiring",
              setUpstream: false,
              outputExcerpt: "! [rejected] non-fast-forward",
              outputTruncated: false,
              message: "Remote has newer commits (non-fast-forward)",
              summary: currentGitStatus.summary,
            };
          }
          currentGitStatus = makeGitStatus({
            branch: "feat/delivery-wiring",
            aheadCount: 0,
          });
          return {
            ok: true,
            operationId: request.operationId ?? "op-feat-ok",
            failureKind: null,
            remoteName: "origin",
            remoteUrl: "https://github.com/Buktal/pamu.git",
            localBranch: "feat/delivery-wiring",
            targetBranch: "feat/delivery-wiring",
            upstreamBranch: "origin/feat/delivery-wiring",
            setUpstream: false,
            outputExcerpt: null,
            outputTruncated: false,
            message: null,
            summary: currentGitStatus.summary,
          };
        },
        getBranchPullRequestStatus:
          async (): Promise<BranchPullRequestStatus> => ({
            available: true,
            unavailableReason: null,
            message: null,
            forgeKind: "github",
            host: "github.com",
            repositoryKey: "Buktal/pamu",
            currentBranch: "feat/delivery-wiring",
            pullRequest: currentPr,
            compareUrl:
              "https://github.com/Buktal/pamu/compare/main...feat%2Fdelivery-wiring?expand=1",
            fromCache: false,
            retryAfterMs: null,
          }),
        preparePullRequest: async () =>
          makePrepareResult({ existingPullRequest: currentPr }),
        createPullRequest: async (request) => {
          createPrRequests.push(request);
          currentPr = createdPr;
          return {
            outcome: "created",
            pullRequest: createdPr,
          };
        },
        listPullRequestLinkedThreads: async () => linkedThreads,
      },
    });

    const target = createExecutionRootTarget({
      workspaceId: WORKSPACE_ID,
      workspacePath: WORKSPACE_PATH,
    });
    await workspaceGitStore.getState().bindExecutionRoot(target);
    syncStoresFromWorkspaceGit(THREAD_AUTHOR_ID);

    // 1. Default branch push confirmation gate in GitPushDialog.
    await gitWorkflowStore.getState().openPushDialog();
    const unconfirmedMainHtml = await renderMarkup(
      "en-US",
      createElement(GitPushDialogBody, {
        preview: gitWorkflowStore.getState().pushPreview,
        previewLoading: false,
        previewError: null,
        previewErrorId: null,
        selectedRemote: "origin",
        confirmDefaultBranch: false,
        writeLeaseBusy: false,
        pushing: false,
        cancellingPush: false,
        pushResult: null,
        pushFailure: null,
        activeBranchPullRequest: null,
        onSelectRemote: NOOP,
        onRefreshPreview: NOOP,
        onConfirmDefaultBranchChange: NOOP,
        onSwitchToCreateBranch: NOOP,
        onSubmit: NOOP,
        onCancelActivePush: NOOP,
        onOpenPullRequest: NOOP,
        onClose: NOOP,
      }),
      { inDialog: true },
    );
    expect(unconfirmedMainHtml).toContain(
      'data-testid="git-push-default-branch-warning"',
    );
    expect(extractButtonTag(unconfirmedMainHtml, "git-push-submit")).toContain(
      'disabled=""',
    );

    expect(await gitWorkflowStore.getState().submitPush()).toBe(false);
    expect(pushRequests).toHaveLength(0);

    gitWorkflowStore.getState().setConfirmDefaultBranch(true);
    expect(await gitWorkflowStore.getState().submitPush()).toBe(true);
    expect(pushRequests).toHaveLength(1);
    expect(pushRequests[0].confirmDefaultBranch).toBe(true);
    gitWorkflowStore.getState().closePushDialog();

    // 2. Feature branch push: `non_fast_forward` failure -> retry succeeds -> post-push Create PR CTA.
    currentGitStatus = makeGitStatus({
      branch: "feat/delivery-wiring",
      aheadCount: 1,
    });
    await workspaceGitStore.getState().refreshStatus({ invalidateDiffs: true });
    syncStoresFromWorkspaceGit(THREAD_AUTHOR_ID);

    await gitWorkflowStore.getState().openPushDialog();
    expect(await gitWorkflowStore.getState().submitPush()).toBe(false);
    expect(gitWorkflowStore.getState().pushFailure?.kind).toBe(
      "non_fast_forward",
    );

    const nffHtml = await renderMarkup(
      "en-US",
      createElement(GitPushDialogBody, {
        preview: gitWorkflowStore.getState().pushPreview,
        previewLoading: false,
        previewError: null,
        previewErrorId: null,
        selectedRemote: "origin",
        confirmDefaultBranch: false,
        writeLeaseBusy: false,
        pushing: false,
        cancellingPush: false,
        pushResult: null,
        pushFailure: gitWorkflowStore.getState().pushFailure,
        activeBranchPullRequest: null,
        onSelectRemote: NOOP,
        onRefreshPreview: NOOP,
        onConfirmDefaultBranchChange: NOOP,
        onSwitchToCreateBranch: NOOP,
        onSubmit: NOOP,
        onCancelActivePush: NOOP,
        onOpenPullRequest: NOOP,
        onClose: NOOP,
      }),
      { inDialog: true },
    );
    expect(nffHtml).toContain('data-testid="git-push-failure"');

    // Retry push succeeds and renders post-push "Create PR" handoff button.
    expect(await gitWorkflowStore.getState().submitPush()).toBe(true);
    const pushSuccessHtml = await renderMarkup(
      "en-US",
      createElement(GitPushDialogBody, {
        preview: gitWorkflowStore.getState().pushPreview,
        previewLoading: false,
        previewError: null,
        previewErrorId: null,
        selectedRemote: "origin",
        confirmDefaultBranch: false,
        writeLeaseBusy: false,
        pushing: false,
        cancellingPush: false,
        pushResult: gitWorkflowStore.getState().pushResult,
        pushFailure: null,
        activeBranchPullRequest: null,
        onSelectRemote: NOOP,
        onRefreshPreview: NOOP,
        onConfirmDefaultBranchChange: NOOP,
        onSwitchToCreateBranch: NOOP,
        onSubmit: NOOP,
        onCancelActivePush: NOOP,
        onOpenPullRequest: NOOP,
        onClose: NOOP,
      }),
      { inDialog: true },
    );
    expect(pushSuccessHtml).toContain('data-testid="git-push-open-pr"');

    // 3. Handoff via `OPEN_PULL_REQUEST_DIALOG_EVENT` payload opens `GitPullRequestDialog` -> Draft PR creation.
    const handoffDetail: OpenPullRequestDialogDetail = {
      preferStatusPopover: false,
    };
    expect(OPEN_PULL_REQUEST_DIALOG_EVENT).toBe(
      "pamu:open-pull-request-dialog",
    );
    handleOpenPullRequestEvent(handoffDetail);
    // Allow the async preparePromise kicked off by `openCreatePullRequestDialog` to settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pullRequestStore.getState().dialogOpen).toBe(true);
    expect(pullRequestStore.getState().prepareResult?.ready).toBe(true);

    const toast = createToastCapture();
    try {
      pullRequestStore.getState().setCallbacks({
        onPullRequestCreated: (result) => {
          appToast.success(`Created PR #${result.pullRequest.number}`);
        },
      });
      pullRequestStore.getState().setDraft(true);
      pullRequestStore.getState().setTitle("feat: end-to-end remote delivery");
      const created = await pullRequestStore
        .getState()
        .submitCreatePullRequest();
      expect(created).toBe(true);
      expect(createPrRequests).toHaveLength(1);
      expect(createPrRequests[0].draft).toBe(true);
      expect(createPrRequests[0].threadId).toBe(THREAD_AUTHOR_ID);
      expect(toast.latestNotice()).toContain("#115");
    } finally {
      toast.dispose();
    }

    // 4. Re-opening `GitPullRequestDialog` when an open PR now exists renders existing PR continuation card.
    await pullRequestStore.getState().openCreatePullRequestDialog();
    const existingPrDialogHtml = await renderMarkup(
      "en-US",
      createElement(GitPullRequestDialogBody, {
        preparing: false,
        prepareResult: pullRequestStore.getState().prepareResult,
        prepareError: null,
        prepareErrorId: null,
        baseBranch: pullRequestStore.getState().baseBranch,
        title: pullRequestStore.getState().title,
        body: pullRequestStore.getState().body,
        draft: pullRequestStore.getState().draft,
        creating: false,
        createResult: null,
        createError: null,
        createErrorCode: null,
        createErrorId: null,
        onBaseBranchChange: NOOP,
        onTitleChange: NOOP,
        onBodyChange: NOOP,
        onDraftChange: NOOP,
        onRecheck: NOOP,
        onPushBranchFirst: NOOP,
        onSubmit: NOOP,
        onViewStatus: NOOP,
        onOpenInBrowser: NOOP,
        onClose: NOOP,
      }),
      { inDialog: true },
    );
    expect(existingPrDialogHtml).toContain('data-testid="pr-existing-card"');
    expect(existingPrDialogHtml).toContain("#115");
    expect(existingPrDialogHtml).not.toContain(
      'data-testid="pr-create-submit"',
    );
    pullRequestStore.getState().closePullRequestDialog();

    // 5. `preferStatusPopover: true` opens Changes pane + PR status popover, renders review decision,
    //    grouped CI checks (`attention`, `running`, collapsed `completed`), and navigates on Linked Thread click.
    handleOpenPullRequestEvent({ preferStatusPopover: true });
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneTab).toBe("changes");
    expect(pullRequestStore.getState().statusPopoverOpen).toBe(true);

    await pullRequestStore.getState().loadLinkedThreads(createdPr);
    const prSlice = getExecutionRootPullRequestSlice(
      pullRequestStore.getState().byRoot,
      pullRequestStore.getState().activeRootKey,
    );
    expect(prSlice.linkedThreads).toHaveLength(2);

    // Toolbar now shows the compact `#115` PR status pill with failing checks dot.
    const prToolbarHtml = await renderMarkup(
      "en-US",
      createElement(WorkspaceChangesToolbar, {
        activeSource: "unstaged",
        unstagedCount: 0,
        stagedCount: 0,
        visibleCount: 0,
        totalChangeCount: 0,
        aheadCount: 0,
        currentBranch: "feat/delivery-wiring",
        upstreamBranch: "origin/feat/delivery-wiring",
        remotes: ["origin"],
        hasRemotes: true,
        detachedHead: false,
        branchPullRequest: prSlice.status?.pullRequest ?? null,
        writeLeaseBusy: false,
        mutating: false,
        refreshing: false,
        displayedMutationError: null,
        onSourceChange: NOOP,
        onBatchStageAction: NOOP,
        onOpenCommitDialog: NOOP,
        onOpenPushDialog: NOOP,
        onOpenCreatePullRequest: NOOP,
        onManualRefresh: NOOP,
        onDismissMutationError: NOOP,
      }),
    );
    expect(prToolbarHtml).toContain(
      'data-testid="git-changes-pr-status-trigger"',
    );
    expect(prToolbarHtml).toContain("#115");

    const popoverHtml = await renderMarkup(
      "en-US",
      createElement(PullRequestStatusPopoverBody, {
        pullRequest: createdPr,
        refreshing: false,
        showCompletedChecks: false,
        linkedThreads: prSlice.linkedThreads,
        linkedThreadsLoading: false,
        linkedThreadsError: null,
        activeThreadId: THREAD_AUTHOR_ID,
        onToggleCompletedChecks: NOOP,
        onRefresh: NOOP,
        onOpenExternalUrl: NOOP,
        onRetryLinkedThreads: NOOP,
        onSelectLinkedThread: NOOP,
      }),
    );
    expect(popoverHtml).toContain('data-testid="pr-review-section"');
    expect(popoverHtml).toContain("clippy-strict");
    expect(popoverHtml).toContain("windows-build");
    expect(popoverHtml).toContain('data-testid="pr-checks-completed-toggle"');
    expect(popoverHtml).toContain(
      `data-testid="pr-linked-thread-${THREAD_PEER_ID}"`,
    );

    // Clicking the linked peer thread updates `useNavigationStore` (exiting settings) and closes the status popover.
    useNavigationStore.getState().setActiveView("settings");
    let popoverClosed = false;
    navigateToPullRequestLinkedThread(prSlice.linkedThreads[1], {
      onBeforeNavigate: () => {
        pullRequestStore.getState().setStatusPopoverOpen(false);
        popoverClosed = true;
      },
    });
    expect(popoverClosed).toBe(true);
    expect(pullRequestStore.getState().statusPopoverOpen).toBe(false);
    expect(useNavigationStore.getState().activeWorkspaceId).toBe(WORKSPACE_ID);
    expect(useNavigationStore.getState().activeThreadId).toBe(THREAD_PEER_ID);
    expect(useNavigationStore.getState().activeView).toBe("home");
  });

  test("ExitConfirmDialog surfaces activeGitDeliveries during in-flight push and PR creation across locales", async () => {
    const activeDeliveries: ActiveGitDeliverySummary[] = [
      {
        operationId: "delivery-push-115",
        kind: "push",
        workspaceId: WORKSPACE_ID,
        workspaceName: "Pamu",
        executionRoot: WORKSPACE_PATH,
        branchName: "feat/delivery-wiring",
        remoteName: "origin",
      },
      {
        operationId: "delivery-pr-115",
        kind: "create_pull_request",
        workspaceId: WORKSPACE_ID,
        workspaceName: "Pamu",
        executionRoot: WORKSPACE_PATH,
        branchName: "feat/delivery-wiring",
        remoteName: "origin",
      },
    ];
    const exitSummary: RuntimeExitSummary = {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      activeWorktreeCreations: [],
      activeCheckpointRestores: [],
      activeGitDeliveries: activeDeliveries,
      activeCompactions: [],

      activeTerminals: [],
      activeLocalGitWrites: [],
    };

    expect(
      countPendingExitBarrierItems(createExitSummary(exitSummary)),
    ).toBeGreaterThan(0);

    const enHtml = await renderMarkup(
      "en-US",
      createElement(ExitConfirmDialogBody, {
        exitPrompt: exitSummary,
        exitSettling: false,
        onCancelExit: NOOP,
        onConfirmExit: NOOP,
      }),
      { inDialog: true },
    );
    expect(enHtml).toContain('data-testid="exit-git-deliveries-section"');
    expect(enHtml).toContain(
      'data-testid="exit-git-delivery-delivery-push-115"',
    );
    expect(enHtml).toContain('data-testid="exit-git-delivery-delivery-pr-115"');
    expect(enHtml).toContain("feat/delivery-wiring");

    const zhHtml = await renderMarkup(
      "zh-CN",
      createElement(ExitConfirmDialogBody, {
        exitPrompt: exitSummary,
        exitSettling: false,
        onCancelExit: NOOP,
        onConfirmExit: NOOP,
      }),
      { inDialog: true },
    );
    expect(zhHtml).toContain('data-testid="exit-git-deliveries-section"');
    expect(zhHtml).toContain("推送中");
    expect(zhHtml).toContain("创建 PR 中");
  });
});
