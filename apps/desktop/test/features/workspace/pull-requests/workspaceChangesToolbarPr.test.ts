/**
 * Unit and static-markup tests for `WorkspaceChangesToolbar` Push & PR controls
 * and `openPullRequestAction` delivery coordination wiring.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  BranchPullRequestStatus,
  PullRequestSnapshot,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  resetAppStateForTests,
  resetPullRequestStoreForTests,
} from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  WorkspaceChangesToolbar,
  type WorkspaceChangesToolbarProps,
} from "@/features/workspace/changes/WorkspaceChangesToolbar";
import { openPullRequestAction } from "@/features/workspace/delivery";
import { pullRequestStore } from "@/features/workspace/pull-requests";
import i18n from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { useLayoutStore } from "@/state";

const NOOP = () => {};

// Builds a baseline PullRequestSnapshot fixture for toolbar pill assertions.
function makePr(
  overrides: Partial<PullRequestSnapshot> = {},
): PullRequestSnapshot {
  return {
    forgeKind: "github",
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    number: 114,
    url: "https://github.com/Buktal/pamu/pull/114",
    title: "feat: PR toolbar integration",
    state: "open",
    isDraft: false,
    headBranch: "feat/pr-panel",
    headOwner: null,
    baseBranch: "main",
    authorLogin: "Buktal",
    reviewDecision: "approved",
    reviewers: [],
    checksState: "passing",
    checks: [],
    mergeability: "mergeable",
    mergeStateStatus: "CLEAN",
    additions: 50,
    deletions: 10,
    changedFiles: 3,
    updatedAt: "2026-12-03T10:00:00Z",
    fetchedAt: 1_700_000_000_000,
    ...overrides,
  };
}

// Builds default props for `WorkspaceChangesToolbar`.
function makeToolbarProps(
  overrides: Partial<WorkspaceChangesToolbarProps> = {},
): WorkspaceChangesToolbarProps {
  return {
    activeSource: "unstaged",
    unstagedCount: 2,
    stagedCount: 1,
    visibleCount: 2,
    totalChangeCount: 3,
    aheadCount: 2,
    currentBranch: "feat/pr-panel",
    upstreamBranch: "origin/feat/pr-panel",
    remotes: ["origin"],
    hasRemotes: true,
    detachedHead: false,
    branchPullRequest: null,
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
    ...overrides,
  };
}

// Renders `WorkspaceChangesToolbar` in the requested locale.
async function renderToolbar(
  locale: "zh-CN" | "en-US",
  props: WorkspaceChangesToolbarProps,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(
        TooltipProvider,
        null,
        createElement(WorkspaceChangesToolbar, props),
      ),
    ),
  );
}

// Extracts the opening `<button ...>` tag for a given `data-testid`.
function extractButtonTag(html: string, testId: string): string {
  const match = html.match(
    new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`),
  );
  if (!match) {
    throw new Error(`Expected button with data-testid="${testId}"`);
  }
  return match[0];
}

afterEach(async () => {
  resetPullRequestStoreForTests();
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

describe("WorkspaceChangesToolbar Push & PR integration", () => {
  test("renders Push button with aheadCount badge and overflow menu when no branch PR exists", async () => {
    const html = await renderToolbar("en-US", makeToolbarProps());

    expect(extractButtonTag(html, "git-changes-push-trigger")).not.toContain(
      'disabled=""',
    );
    expect(html).toContain('data-testid="git-changes-push-ahead-badge"');
    expect(html).toContain("↑2");
    expect(html).toContain('data-testid="git-changes-more-actions"');
    expect(html).not.toContain('data-testid="git-changes-pr-status-trigger"');
  });

  test("hides Push when tracked & up-to-date, allows Publish on alias upstream (origin/main) with aheadCount === 0 (S6), and disables when detached", async () => {
    const upToDateHtml = await renderToolbar(
      "en-US",
      makeToolbarProps({
        aheadCount: 0,
        currentBranch: "feat/pr-panel",
        upstreamBranch: "origin/feat/pr-panel",
      }),
    );
    expect(upToDateHtml).not.toContain(
      'data-testid="git-changes-push-trigger"',
    );
    expect(upToDateHtml).toContain('data-testid="git-changes-more-actions"');

    // Alias-upstream feature branch (`feat/foo` tracking `origin/main`) with 0 ahead MUST keep Push enabled.
    const aliasUpstreamHtml = await renderToolbar(
      "en-US",
      makeToolbarProps({
        aheadCount: 0,
        currentBranch: "feat/foo",
        upstreamBranch: "origin/main",
      }),
    );
    expect(
      extractButtonTag(aliasUpstreamHtml, "git-changes-push-trigger"),
    ).not.toContain('disabled=""');

    const detachedHtml = await renderToolbar(
      "en-US",
      makeToolbarProps({ detachedHead: true, aheadCount: 1 }),
    );
    expect(
      extractButtonTag(detachedHtml, "git-changes-push-trigger"),
    ).toContain('disabled=""');
  });

  test("replaces Create PR with compact #number status pill, review icon, and CI rollup dot when PR exists", async () => {
    const failingPr = makePr({
      number: 277,
      reviewDecision: "approved",
      checksState: "failing",
    });
    const html = await renderToolbar(
      "zh-CN",
      makeToolbarProps({ branchPullRequest: failingPr }),
    );

    expect(html).toContain('data-testid="git-changes-pr-status-trigger"');
    expect(html).toContain("#277");
    expect(html).toContain('data-testid="git-changes-pr-checks-dot"');
    expect(html).toContain("bg-destructive");
    expect(html).not.toContain('data-testid="git-changes-create-pr-trigger"');

    const gitlabMr = makePr({
      forgeKind: "gitlab",
      host: "gitlab.com",
      repositoryKey: "team/platform/api",
      number: 19,
      url: "https://gitlab.com/team/platform/api/-/merge_requests/19",
      checksState: "passing",
    });
    const gitlabHtml = await renderToolbar(
      "en-US",
      makeToolbarProps({ branchPullRequest: gitlabMr }),
    );
    expect(gitlabHtml).toContain('data-testid="git-changes-pr-status-trigger"');
    expect(gitlabHtml).toContain("!19");
    expect(gitlabHtml).not.toContain("#19");
  });

  test("routes openPullRequestAction to create dialog or Changes status popover cleanly", async () => {
    const existingPr = makePr({ number: 314 });
    const branchStatus: BranchPullRequestStatus = {
      available: true,
      unavailableReason: null,
      message: null,
      forgeKind: "github",
      host: "github.com",
      repositoryKey: "Buktal/pamu",
      currentBranch: "feat/pr-panel",
      pullRequest: existingPr,
      compareUrl: null,
      fromCache: false,
      retryAfterMs: null,
    };

    installTestTransports({
      agent: {
        getBranchPullRequestStatus: async () => branchStatus,
        listPullRequestLinkedThreads: async () => [],
        preparePullRequest: async () => ({
          ready: true,
          unavailableReason: null,
          message: null,
          forgeKind: "github",
          host: "github.com",
          repositoryKey: "Buktal/pamu",
          headBranch: "feat/pr-panel",
          headOwner: null,
          defaultBaseBranch: "main",
          branchPushed: true,
          aheadCount: 0,
          behindCount: 0,
          headEqualsBase: false,
          pushRemoteName: "origin",
          targetRemoteName: "origin",
          availableTargetRemotes: [],
          isCrossRepoFork: false,
          pushedRemoteBranch: "feat/pr-panel",
          existingPullRequest: null,
          suggestedTitle: "feat: PR",
          suggestedBody: "",
          compareUrl: null,
          ghVersion: "2.65.0",
          ghAccount: "Buktal",
        }),
      },
    });

    const rootKey = buildExecutionRootKey("ws-1", null);
    pullRequestStore.getState().syncExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey,
      branchName: "feat/pr-panel",
      threadId: "t-1",
      gitAvailable: true,
      hasRemotes: true,
      detachedHead: false,
    });

    // Without cached open PR, opens Create PR dialog.
    await openPullRequestAction({ preferStatusPopover: false });
    expect(pullRequestStore.getState().dialogOpen).toBe(true);
    pullRequestStore.getState().closePullRequestDialog();

    // With cached open PR and preferStatusPopover, opens Changes side pane & PR status popover.
    await pullRequestStore
      .getState()
      .refreshBranchStatus({ forceRefresh: true });
    await openPullRequestAction({ preferStatusPopover: true });
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().activeSidePaneTabId).toBe("changes");
    expect(pullRequestStore.getState().statusPopoverOpen).toBe(true);
    expect(pullRequestStore.getState().dialogOpen).toBe(false);
  });

  test("renders diverged pull Merge/Rebase strategy selector, background push banner, and renamed non-default upstream state", async () => {
    const divergedHtml = await renderToolbar(
      "en-US",
      makeToolbarProps({
        remoteSyncDiverged: true,
        displayedMutationError: i18n.t("git.remoteSyncDivergedError"),
        onPullRemote: () => {},
        onDismissRemoteSyncDiverged: () => {},
      }),
    );
    expect(divergedHtml).toContain(
      'data-testid="git-remote-sync-diverged-banner"',
    );
    expect(divergedHtml).toContain('data-testid="git-pull-strategy-merge"');
    expect(divergedHtml).toContain('data-testid="git-pull-strategy-rebase"');
    expect(divergedHtml).not.toContain(
      'data-testid="git-mutation-error-banner"',
    );

    const bgPushHtml = await renderToolbar(
      "zh-CN",
      makeToolbarProps({
        backgroundPushing: true,
        cancellingPush: false,
        onCancelActivePush: () => {},
      }),
    );
    expect(bgPushHtml).toContain('data-testid="git-push-background-banner"');
    expect(bgPushHtml).toContain('data-testid="git-push-background-view"');
    expect(bgPushHtml).toContain('data-testid="git-push-background-cancel"');

    // Renamed non-default upstream with 0 ahead commits is treated as up-to-date (no Publish button).
    const renamedUpToDateHtml = await renderToolbar(
      "en-US",
      makeToolbarProps({
        aheadCount: 0,
        currentBranch: "feat/local-alias",
        upstreamBranch: "origin/team-feature",
        defaultBranch: "main",
        remotes: ["origin"],
      }),
    );
    expect(renamedUpToDateHtml).not.toContain(
      'data-testid="git-changes-push-trigger"',
    );
  });
});
