/**
 * Static-markup unit tests for `GitPushDialogBody`, verifying the pre-push verification card
 * (multi-remote selector, redacted URL, branch mapping + `--set-upstream`, 50-commit truncation),
 * default-branch secondary confirmation gate, in-flight cancellation, structured `GitPushFailureKind`
 * recovery + copy-error affordance, and post-push one-click Create/View PR continuation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  GIT_PUSH_PREVIEW_MAX_COMMITS,
  type GitPushBranchResult,
  type GitPushFailureKind,
  type GitPushPreview,
  type PullRequestSnapshot,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { Dialog } from "@/components/ui/dialog";
import {
  GitPushDialogBody,
  type GitPushDialogBodyProps,
  type GitPushFailureState,
  resolvePushFailureCopyKeys,
} from "@/features/workspace/git";
import i18n from "@/i18n";

const NOOP = () => {};

// Builds a deterministic GitPushPreview fixture for static rendering assertions.
function makePreview(overrides: Partial<GitPushPreview> = {}): GitPushPreview {
  return {
    available: true,
    failureKind: null,
    message: null,
    localBranch: "feat/remote-push",
    remoteName: "origin",
    remoteUrl: "https://github.com/Buktal/pamu.git",
    targetBranch: "feat/remote-push",
    upstreamBranch: "origin/feat/remote-push",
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
        subject: "feat: add remote push dialog",
        authorName: "Pamu Dev",
        authoredAt: 1700000000,
      },
      {
        oid: "2222222222222222222222222222222222222222",
        shortOid: "2222222",
        subject: "test: cover default branch guard",
        authorName: "Pamu Dev",
        authoredAt: 1700000100,
      },
    ],
    commitsTruncated: false,
    dirty: false,
    forgeKind: "github",
    ...overrides,
  };
}

// Builds default props for `GitPushDialogBody` with targeted test overrides.
function makeProps(
  overrides: Partial<GitPushDialogBodyProps> = {},
): GitPushDialogBodyProps {
  return {
    preview: makePreview(),
    previewLoading: false,
    previewError: null,
    previewErrorId: null,
    selectedRemote: "origin",
    confirmDefaultBranch: false,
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
    ...overrides,
  };
}

// Renders `GitPushDialogBody` inside I18nextProvider and Dialog root for the requested locale.
async function renderDialog(
  locale: "zh-CN" | "en-US",
  props: GitPushDialogBodyProps,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(
        Dialog,
        { open: true },
        createElement(GitPushDialogBody, props),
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
  await i18n.changeLanguage("zh-CN");
});

describe("GitPushDialogBody", () => {
  test("renders multi-remote selector, redacted URL, first-publish --set-upstream badge, and 50-commit truncation note", async () => {
    const fiftyCommits = Array.from({ length: 50 }, (_, index) => ({
      oid: `${String(index).padStart(40, "0")}`,
      shortOid: `abc${String(index).padStart(4, "0")}`,
      subject: `commit #${index + 1}`,
      authorName: "Pamu Dev",
      authoredAt: 1700000000 + index,
    }));

    const html = await renderDialog(
      "en-US",
      makeProps({
        preview: makePreview({
          setUpstream: true,
          upstreamBranch: null,
          availableRemotes: ["origin", "fork"],
          aheadCount: 53,
          behindCount: 1,
          dirty: true,
          commits: fiftyCommits,
          commitsTruncated: true,
        }),
      }),
    );

    expect(html).toContain('data-testid="git-push-remote-selector"');
    expect(html).toContain('data-testid="git-push-remote-url"');
    expect(html).toContain("https://github.com/Buktal/pamu.git");
    expect(html).toContain('data-testid="git-push-branch-mapping"');
    expect(html).toContain("feat/remote-push");
    expect(html).toContain("origin/feat/remote-push");
    expect(html).toContain('data-testid="git-push-set-upstream-badge"');
    expect(html).toContain("--set-upstream");
    expect(html).toContain('data-testid="git-push-commits-list"');
    expect(html).toContain('data-testid="git-push-commit-time"');
    expect(html).toContain(new Date(1700000000 * 1000).toISOString());
    expect(html).toContain('data-testid="git-push-commits-truncated"');
    expect(html).toContain(
      i18n.t("git.pushCommitsTruncatedNote", {
        shown: GIT_PUSH_PREVIEW_MAX_COMMITS,
        total: 53,
      }),
    );
    expect(html).toContain(i18n.t("git.pushBehindWarning", { count: 1 }));
    expect(html).toContain(i18n.t("git.pushDirtyNotice"));
    expect(extractButtonTag(html, "git-push-submit")).not.toContain(
      'disabled=""',
    );
    expect(html).toContain("Publish &amp; push");
  });

  test("enforces mandatory default-branch confirmation with warning-surface tokens and Create Branch shortcut", async () => {
    const unconfirmedHtml = await renderDialog(
      "zh-CN",
      makeProps({
        preview: makePreview({
          localBranch: "main",
          targetBranch: "main",
          upstreamBranch: "origin/main",
          isDefaultBranch: true,
          defaultBranch: "main",
          aheadCount: 1,
        }),
        confirmDefaultBranch: false,
      }),
    );

    expect(unconfirmedHtml).toContain(
      'data-testid="git-push-default-branch-warning"',
    );
    expect(unconfirmedHtml).toContain("bg-warning-surface");
    expect(unconfirmedHtml).toContain("text-warning-surface-foreground");
    expect(unconfirmedHtml).toContain(
      'data-testid="git-push-create-branch-shortcut"',
    );
    expect(unconfirmedHtml).toContain(
      'data-testid="git-push-confirm-default-branch"',
    );
    expect(extractButtonTag(unconfirmedHtml, "git-push-submit")).toContain(
      'disabled=""',
    );

    const confirmedHtml = await renderDialog(
      "zh-CN",
      makeProps({
        preview: makePreview({
          localBranch: "main",
          targetBranch: "main",
          upstreamBranch: "origin/main",
          isDefaultBranch: true,
          defaultBranch: "main",
          aheadCount: 1,
        }),
        confirmDefaultBranch: true,
      }),
    );
    expect(extractButtonTag(confirmedHtml, "git-push-submit")).not.toContain(
      'disabled=""',
    );
  });

  test("shows in-flight progress banner, Run in background button, and Cancel Push button while pushing", async () => {
    const pushingHtml = await renderDialog(
      "en-US",
      makeProps({ pushing: true, cancellingPush: false }),
    );
    expect(pushingHtml).toContain('data-testid="git-push-in-progress"');
    expect(extractButtonTag(pushingHtml, "git-push-background")).not.toContain(
      'disabled=""',
    );
    expect(pushingHtml).toContain(i18n.t("git.pushRunInBackgroundAction"));
    expect(
      extractButtonTag(pushingHtml, "git-push-cancel-active"),
    ).not.toContain('disabled=""');
    expect(pushingHtml).toContain(i18n.t("git.pushCancelActiveAction"));

    const cancellingHtml = await renderDialog(
      "en-US",
      makeProps({ pushing: true, cancellingPush: true }),
    );
    expect(
      extractButtonTag(cancellingHtml, "git-push-cancel-active"),
    ).toContain('disabled=""');
    expect(cancellingHtml).toContain(i18n.t("git.pushCancellingAction"));
  });

  test("renders structured recovery guidance, sanitized details, copy error, and Retry CTA across GitPushFailureKind values", async () => {
    const kinds: GitPushFailureKind[] = [
      "non_fast_forward",
      "auth_failed",
      "permission_denied",
      "host_key_unverified",
      "remote_rejected",
      "hook_failed",
    ];

    for (const kind of kinds) {
      const failure: GitPushFailureState = {
        kind,
        message: `Failure summary for ${kind}`,
        outputExcerpt: `stderr excerpt for ${kind}`,
        outputTruncated: kind === "hook_failed",
        errorId: kind === "auth_failed" ? "err-push-99" : null,
      };
      const html = await renderDialog(
        "en-US",
        makeProps({ pushFailure: failure }),
      );
      const copyKeys = resolvePushFailureCopyKeys(kind);

      expect(html).toContain('data-testid="git-push-failure"');
      expect(html).toContain(`data-failure-kind="${kind}"`);
      expect(html).toContain(i18n.t(copyKeys.titleKey));
      expect(html).toContain(i18n.t(copyKeys.guidanceKey));
      expect(html).toContain('data-testid="git-push-copy-error"');
      expect(html).toContain(`stderr excerpt for ${kind}`);
      expect(html).toContain(i18n.t("git.pushRetryAction"));
      if (kind === "hook_failed") {
        expect(html).toContain(i18n.t("git.pushFailureOutputTruncated"));
      }
      if (kind === "auth_failed") {
        expect(html).toContain("Pamu Error ID: err-push-99");
      }
    }
  });

  test("renders post-push success feedback with one-click Create PR or View PR continuation", async () => {
    const pushResult: GitPushBranchResult = {
      ok: true,
      operationId: "op-success-1",
      failureKind: null,
      remoteName: "origin",
      remoteUrl: "https://github.com/Buktal/pamu.git",
      localBranch: "feat/remote-push",
      targetBranch: "feat/remote-push",
      upstreamBranch: "origin/feat/remote-push",
      setUpstream: true,
      outputExcerpt: null,
      outputTruncated: false,
      message: null,
      summary: {
        available: true,
        reason: null,
        repoRoot: "/repo",
        workspacePrefix: null,
        currentBranch: "feat/remote-push",
        detachedHead: false,
        headOid: "1111111",
        upstreamBranch: "origin/feat/remote-push",
        aheadCount: 0,
        behindCount: 0,
        defaultBranch: "main",
        remotes: ["origin"],
        dirty: false,
        unstagedCount: 0,
        stagedCount: 0,
        conflictedCount: 0,
        totalAdditions: 0,
        totalDeletions: 0,
        userName: "Pamu Dev",
        userEmail: "dev@pamu.local",
        operationInProgress: null,
        preparedCommitMessage: null,
        headCommitMessage: null,
      },
    };

    const createPrHtml = await renderDialog(
      "en-US",
      makeProps({ pushResult, activeBranchPullRequest: null }),
    );
    expect(createPrHtml).toContain('data-testid="git-push-success"');
    expect(createPrHtml).toContain("origin/feat/remote-push");
    expect(createPrHtml).toContain('data-testid="git-push-open-pr"');
    expect(createPrHtml).toContain(i18n.t("git.pushOpenPrAction"));

    const existingPr: PullRequestSnapshot = {
      forgeKind: "github",
      host: "github.com",
      repositoryKey: "Buktal/pamu",
      number: 204,
      url: "https://github.com/Buktal/pamu/pull/204",
      title: "feat: remote push UI",
      state: "open",
      isDraft: false,
      headBranch: "feat/remote-push",
      headOwner: null,
      baseBranch: "main",
      authorLogin: "Buktal",
      reviewDecision: "approved",
      reviewers: [],
      checksState: "passing",
      checks: [],
      mergeability: "mergeable",
      mergeStateStatus: "CLEAN",
      additions: 120,
      deletions: 10,
      changedFiles: 5,
      updatedAt: "2026-12-03T10:00:00Z",
      fetchedAt: 1700000000,
    };

    const viewPrHtml = await renderDialog(
      "zh-CN",
      makeProps({ pushResult, activeBranchPullRequest: existingPr }),
    );
    expect(viewPrHtml).toContain('data-testid="git-push-open-pr"');
    expect(viewPrHtml).toContain(
      i18n.t("git.pushViewPrAction", { number: 204 }),
    );

    const viewMrHtml = await renderDialog(
      "en-US",
      makeProps({
        pushResult,
        activeBranchPullRequest: {
          ...existingPr,
          forgeKind: "gitlab",
          host: "gitlab.com",
          number: 19,
          url: "https://gitlab.com/team/platform/api/-/merge_requests/19",
        },
      }),
    );
    expect(viewMrHtml).toContain(
      i18n.t("git.pushViewMrAction", { number: 19 }),
    );
  });
});
