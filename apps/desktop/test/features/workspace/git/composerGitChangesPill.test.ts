/**
 * Static-markup unit tests for `ComposerGitChangesPill` and `ComposerGitChangesPopoverBody`,
 * verifying visibility when clean with outgoing commits (`aheadCount > 0`) or an open PR,
 * hiding when clean with zero ahead and no open PR, and context-aware Commit / Push / PR actions
 * with write-lease, detached-HEAD, and no-remote guards across `zh-CN` and `en-US`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  GitChangeEntry,
  GitStatusSnapshot,
  PullRequestSnapshot,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  ComposerGitChangesPillTrigger,
  ComposerGitChangesPopoverBody,
  hasMatchingBranchUpstream,
} from "@/features/workspace/git";
import i18n from "@/i18n";

const NOOP = () => {};

// Creates a minimal changed file entry fixture.
function makeEntry(path: string): GitChangeEntry {
  return {
    path,
    workspaceRelativePath: path,
    originalPath: null,
    kind: "modified",
    additions: 5,
    deletions: 2,
    isBinary: false,
    staged: false,
    conflicted: false,
    untracked: false,
  };
}

// Builds a customizable GitStatusSnapshot fixture for composer pill rendering tests.
function makeStatus(overrides?: {
  available?: boolean;
  branch?: string | null;
  detachedHead?: boolean;
  upstreamBranch?: string | null;
  aheadCount?: number;
  remotes?: string[];
  unstaged?: GitChangeEntry[];
}): GitStatusSnapshot {
  const unstaged = overrides?.unstaged ?? [];
  return {
    workspaceId: "ws-1",
    worktreePath: null,
    executionRootKey: "ws-1",
    summary: {
      available: overrides?.available ?? true,
      reason: null,
      repoRoot: "/repo",
      workspacePrefix: null,
      currentBranch:
        overrides?.branch !== undefined ? overrides.branch : "feat/push-ui",
      detachedHead: overrides?.detachedHead ?? false,
      headOid: "abcdef1234567890",
      upstreamBranch:
        overrides?.upstreamBranch !== undefined
          ? overrides.upstreamBranch
          : "origin/feat/push-ui",
      aheadCount: overrides?.aheadCount ?? 0,
      behindCount: 0,
      defaultBranch: "main",
      remotes: overrides?.remotes ?? ["origin"],
      dirty: unstaged.length > 0,
      unstagedCount: unstaged.length,
      stagedCount: 0,
      conflictedCount: 0,
      totalAdditions: unstaged.reduce((sum, item) => sum + item.additions, 0),
      totalDeletions: unstaged.reduce((sum, item) => sum + item.deletions, 0),
      userName: "Pamu Dev",
      userEmail: "dev@pamu.local",
      operationInProgress: null,
      preparedCommitMessage: null,
      headCommitMessage: null,
    },
    staged: [],
    unstaged,
  };
}

// Builds an open PullRequestSnapshot fixture.
function makeOpenPr(
  number = 113,
  overrides: Partial<PullRequestSnapshot> = {},
): PullRequestSnapshot {
  return {
    forgeKind: "github",
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    number,
    url: `https://github.com/Buktal/pamu/pull/${number}`,
    title: "feat: remote push dialog and composer pill",
    state: "open",
    isDraft: false,
    headBranch: "feat/push-ui",
    headOwner: null,
    baseBranch: "main",
    authorLogin: "Buktal",
    reviewDecision: "review_required",
    reviewers: [],
    checksState: "pending",
    checks: [],
    mergeability: "mergeable",
    mergeStateStatus: "CLEAN",
    additions: 42,
    deletions: 7,
    changedFiles: 3,
    updatedAt: "2026-12-03T10:00:00Z",
    fetchedAt: 1700000000,
    ...overrides,
  };
}

// Renders a React element wrapped in I18nextProvider in the requested locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));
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
  await i18n.changeLanguage("zh-CN");
});

describe("ComposerGitChangesPillTrigger & ComposerGitChangesPopoverBody", () => {
  test("hides trigger pill when clean with 0 ahead and no open PR, and stays visible when clean with ahead > 0 or open PR", async () => {
    expect(
      await renderInLocale(
        "zh-CN",
        createElement(ComposerGitChangesPillTrigger, {
          status: makeStatus({ aheadCount: 0, unstaged: [] }),
          activeBranchPullRequest: null,
        }),
      ),
    ).toBe("");

    // Clean working tree with aheadCount > 0 MUST stay visible and summarize outgoing commits.
    const zhAheadHtml = await renderInLocale(
      "zh-CN",
      createElement(ComposerGitChangesPillTrigger, {
        status: makeStatus({ aheadCount: 3, unstaged: [] }),
        activeBranchPullRequest: null,
      }),
    );
    expect(zhAheadHtml).toContain('data-testid="composer-git-changes-pill"');
    expect(zhAheadHtml).toContain("3 个待推送提交");

    const enAheadHtml = await renderInLocale(
      "en-US",
      createElement(ComposerGitChangesPillTrigger, {
        status: makeStatus({ aheadCount: 3, unstaged: [] }),
        activeBranchPullRequest: null,
      }),
    );
    expect(enAheadHtml).toContain("3 commit(s) to push");

    // Clean working tree with 0 ahead but an open PR stays visible with PR badge.
    const prPillHtml = await renderInLocale(
      "en-US",
      createElement(ComposerGitChangesPillTrigger, {
        status: makeStatus({ aheadCount: 0, unstaged: [] }),
        activeBranchPullRequest: makeOpenPr(113),
      }),
    );
    expect(prPillHtml).toContain('data-testid="composer-git-changes-pill"');
    expect(prPillHtml).toContain("PR #113");
  });

  test("renders context-aware Push, Publish, and Create/View PR actions in popover when clean with ahead > 0", async () => {
    const cleanAheadStatus = makeStatus({
      aheadCount: 2,
      upstreamBranch: null,
      unstaged: [],
    });

    const publishHtml = await renderInLocale(
      "en-US",
      createElement(ComposerGitChangesPopoverBody, {
        status: cleanAheadStatus,
        activeBranchPullRequest: null,
        onOpenFileDiff: NOOP,
        onViewAllChanges: NOOP,
        onOpenBranchView: NOOP,
        onOpenCommitDialog: NOOP,
        onOpenPushDialog: NOOP,
        onOpenPullRequest: NOOP,
      }),
    );

    expect(publishHtml).toContain('data-testid="composer-git-ahead-summary"');
    expect(publishHtml).toContain("2 local commit(s) ready to push");
    expect(
      extractButtonTag(publishHtml, "composer-git-push-action"),
    ).not.toContain('disabled=""');
    expect(publishHtml).toContain(i18n.t("git.publishBranchAction"));
    expect(
      extractButtonTag(publishHtml, "composer-git-pr-action"),
    ).not.toContain('disabled=""');
    expect(publishHtml).toContain(i18n.t("git.createPullRequestAction"));

    // With an open PR and tracked upstream, shows Push branch and View PR #113.
    const trackedPrHtml = await renderInLocale(
      "zh-CN",
      createElement(ComposerGitChangesPopoverBody, {
        status: makeStatus({
          aheadCount: 2,
          upstreamBranch: "origin/feat/push-ui",
          unstaged: [],
        }),
        activeBranchPullRequest: makeOpenPr(113),
        onOpenFileDiff: NOOP,
        onViewAllChanges: NOOP,
        onOpenBranchView: NOOP,
        onOpenCommitDialog: NOOP,
        onOpenPushDialog: NOOP,
        onOpenPullRequest: NOOP,
      }),
    );
    expect(trackedPrHtml).toContain(i18n.t("git.pushBranchAction"));
    expect(trackedPrHtml).toContain("查看 PR #113");
  });

  test("enables commit, push, and PR actions with upstream and remotes and disables remote actions when HEAD is detached", async () => {
    const readyHtml = await renderInLocale(
      "en-US",
      createElement(ComposerGitChangesPopoverBody, {
        status: makeStatus({
          aheadCount: 1,
          unstaged: [makeEntry("src/app.ts")],
        }),
        activeBranchPullRequest: null,
        onOpenFileDiff: NOOP,
        onViewAllChanges: NOOP,
        onOpenBranchView: NOOP,
        onOpenCommitDialog: NOOP,
        onOpenPushDialog: NOOP,
        onOpenPullRequest: NOOP,
      }),
    );

    expect(
      extractButtonTag(readyHtml, "composer-git-commit-action"),
    ).not.toContain('disabled=""');
    expect(
      extractButtonTag(readyHtml, "composer-git-push-action"),
    ).not.toContain('disabled=""');
    expect(extractButtonTag(readyHtml, "composer-git-pr-action")).not.toContain(
      'disabled=""',
    );

    const detachedHtml = await renderInLocale(
      "en-US",
      createElement(ComposerGitChangesPopoverBody, {
        status: makeStatus({
          branch: null,
          detachedHead: true,
          aheadCount: 1,
          unstaged: [makeEntry("src/app.ts")],
        }),
        activeBranchPullRequest: null,
        onOpenFileDiff: NOOP,
        onViewAllChanges: NOOP,
        onOpenBranchView: NOOP,
        onOpenCommitDialog: NOOP,
        onOpenPushDialog: NOOP,
        onOpenPullRequest: NOOP,
      }),
    );
    expect(
      extractButtonTag(detachedHtml, "composer-git-commit-action"),
    ).not.toContain('disabled=""');
    expect(
      extractButtonTag(detachedHtml, "composer-git-push-action"),
    ).toContain('disabled=""');
    expect(extractButtonTag(detachedHtml, "composer-git-pr-action")).toContain(
      'disabled=""',
    );
  });

  test("renders PR review-decision icon and CI checks status dot alongside #N in pill trigger and popover PR row (S1)", async () => {
    const approvedFailingPr: PullRequestSnapshot = {
      ...makeOpenPr(245),
      reviewDecision: "approved",
      checksState: "failing",
    };

    const triggerHtml = await renderInLocale(
      "en-US",
      createElement(ComposerGitChangesPillTrigger, {
        status: makeStatus({ aheadCount: 0, unstaged: [] }),
        activeBranchPullRequest: approvedFailingPr,
      }),
    );
    expect(triggerHtml).toContain("PR #245");
    expect(triggerHtml).toContain('data-testid="composer-git-pr-review-icon"');
    expect(triggerHtml).toContain('data-review-decision="approved"');
    expect(triggerHtml).toContain("text-success");
    expect(triggerHtml).toContain('data-testid="composer-git-pr-checks-dot"');
    expect(triggerHtml).toContain('data-checks-state="failing"');
    expect(triggerHtml).toContain("bg-destructive");

    const changesReqPassingPr: PullRequestSnapshot = {
      ...makeOpenPr(246),
      reviewDecision: "changes_requested",
      checksState: "passing",
    };
    const popoverHtml = await renderInLocale(
      "zh-CN",
      createElement(ComposerGitChangesPopoverBody, {
        status: makeStatus({
          aheadCount: 0,
          unstaged: [makeEntry("src/a.ts")],
        }),
        activeBranchPullRequest: changesReqPassingPr,
        onOpenFileDiff: NOOP,
        onViewAllChanges: NOOP,
        onOpenBranchView: NOOP,
        onOpenCommitDialog: NOOP,
        onOpenPushDialog: NOOP,
        onOpenPullRequest: NOOP,
      }),
    );
    expect(popoverHtml).toContain("查看 PR #246");
    expect(popoverHtml).toContain('data-review-decision="changes_requested"');
    expect(popoverHtml).toContain("text-destructive");
    expect(popoverHtml).toContain('data-checks-state="passing"');
    expect(popoverHtml).toContain("bg-success");
  });

  test("allows Publish when a feature branch tracks an alias base upstream like origin/main with aheadCount === 0 (S6)", async () => {
    expect(hasMatchingBranchUpstream("feat/foo", "origin/main")).toBe(false);
    expect(hasMatchingBranchUpstream("feat/foo", "origin/feat/foo")).toBe(true);
    expect(hasMatchingBranchUpstream("feat/foo", null)).toBe(false);
    expect(hasMatchingBranchUpstream("feat/foo", "feat/foo")).toBe(false);
    expect(
      hasMatchingBranchUpstream(
        "feat/local",
        "origin/team-feature",
        ["origin"],
        "main",
      ),
    ).toBe(true);
    expect(
      hasMatchingBranchUpstream(
        "feat/local",
        "origin/trunk",
        ["origin"],
        "trunk",
      ),
    ).toBe(false);
    expect(
      hasMatchingBranchUpstream("team/feat/x", "mirror/team/feat/x", [
        "origin",
        "mirror/team",
      ]),
    ).toBe(true);

    const aliasHtml = await renderInLocale(
      "en-US",
      createElement(ComposerGitChangesPopoverBody, {
        status: makeStatus({
          branch: "feat/foo",
          upstreamBranch: "origin/main",
          aheadCount: 0,
          unstaged: [makeEntry("src/foo.ts")],
        }),
        activeBranchPullRequest: null,
        onOpenFileDiff: NOOP,
        onViewAllChanges: NOOP,
        onOpenBranchView: NOOP,
        onOpenCommitDialog: NOOP,
        onOpenPushDialog: NOOP,
        onOpenPullRequest: NOOP,
      }),
    );
    expect(
      extractButtonTag(aliasHtml, "composer-git-push-action"),
    ).not.toContain('disabled=""');
    expect(aliasHtml).toContain(i18n.t("git.publishBranchAction"));

    // Conversely, matching own upstream with aheadCount === 0 stays disabled as up-to-date.
    const ownUpToDateHtml = await renderInLocale(
      "en-US",
      createElement(ComposerGitChangesPopoverBody, {
        status: makeStatus({
          branch: "feat/foo",
          upstreamBranch: "origin/feat/foo",
          aheadCount: 0,
          unstaged: [makeEntry("src/foo.ts")],
        }),
        activeBranchPullRequest: null,
        onOpenFileDiff: NOOP,
        onViewAllChanges: NOOP,
        onOpenBranchView: NOOP,
        onOpenCommitDialog: NOOP,
        onOpenPushDialog: NOOP,
        onOpenPullRequest: NOOP,
      }),
    );
    expect(
      extractButtonTag(ownUpToDateHtml, "composer-git-push-action"),
    ).toContain('disabled=""');
    expect(ownUpToDateHtml).toContain(i18n.t("git.pushBranchAction"));
  });

  test("renders MR !N sigil in pill trigger and popover rows for GitLab merge requests", async () => {
    const gitlabMr = makeOpenPr(19, {
      forgeKind: "gitlab",
      host: "gitlab.com",
      repositoryKey: "team/platform/api",
      url: "https://gitlab.com/team/platform/api/-/merge_requests/19",
    });

    const triggerHtml = await renderInLocale(
      "en-US",
      createElement(ComposerGitChangesPillTrigger, {
        status: makeStatus({ aheadCount: 0, unstaged: [] }),
        activeBranchPullRequest: gitlabMr,
      }),
    );
    expect(triggerHtml).toContain("MR !19");
    expect(triggerHtml).not.toContain("PR #19");

    const popoverHtml = await renderInLocale(
      "zh-CN",
      createElement(ComposerGitChangesPopoverBody, {
        status: makeStatus({ aheadCount: 0, unstaged: [] }),
        activeBranchPullRequest: gitlabMr,
        onOpenFileDiff: NOOP,
        onViewAllChanges: NOOP,
        onOpenBranchView: NOOP,
        onOpenCommitDialog: NOOP,
        onOpenPushDialog: NOOP,
        onOpenPullRequest: NOOP,
      }),
    );
    expect(popoverHtml).toContain("MR !19");
    expect(popoverHtml).toContain("查看 MR !19");
  });
});
