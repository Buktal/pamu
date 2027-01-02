/**
 * Static-markup unit tests for `GitPullRequestDialogBody`, covering pre-flight loading/error,
 * existing open PR continuation (preventing duplicates), `gh` CLI/auth/permission blockers,
 * non-GitHub `unsupported_host` honest downgrade with compare URL, unpushed/ahead "Push branch first"
 * continuation, `head == base` blocking, Draft PR form, permission-denied retry, and success states.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  CreatePullRequestResult,
  PreparePullRequestResult,
  PullRequestSnapshot,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { Dialog } from "@/components/ui/dialog";
import {
  GitPullRequestDialogBody,
  type GitPullRequestDialogBodyProps,
} from "@/features/workspace/pull-requests";
import i18n from "@/i18n";

const NOOP = () => {};

// Builds a baseline PullRequestSnapshot fixture.
function makePr(
  overrides: Partial<PullRequestSnapshot> = {},
): PullRequestSnapshot {
  return {
    forgeKind: "github",
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    number: 114,
    url: "https://github.com/Buktal/pamu/pull/114",
    title: "feat: PR dialog and review panel",
    state: "open",
    isDraft: false,
    headBranch: "feat/pr-panel",
    headOwner: null,
    baseBranch: "feat/git-remote-delivery",
    authorLogin: "Buktal",
    reviewDecision: "approved",
    reviewers: [],
    checksState: "passing",
    checks: [],
    mergeability: "mergeable",
    mergeStateStatus: "CLEAN",
    additions: 320,
    deletions: 45,
    changedFiles: 12,
    updatedAt: "2026-12-03T10:00:00Z",
    fetchedAt: 1_700_000_000_000,
    ...overrides,
  };
}

// Builds a baseline PreparePullRequestResult fixture.
function makePrepare(
  overrides: Partial<PreparePullRequestResult> = {},
): PreparePullRequestResult {
  return {
    ready: true,
    unavailableReason: null,
    message: null,
    forgeKind: "github",
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    headBranch: "feat/pr-panel",
    headOwner: null,
    defaultBaseBranch: "feat/git-remote-delivery",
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
    suggestedTitle: "feat: add pull request UI",
    suggestedBody: "Summary of changes",
    compareUrl:
      "https://github.com/Buktal/pamu/compare/feat/git-remote-delivery...feat/pr-panel",
    ghVersion: "2.65.0",
    ghAccount: "Buktal",
    ...overrides,
  };
}

// Builds default props for `GitPullRequestDialogBody` with targeted overrides.
function makeProps(
  overrides: Partial<GitPullRequestDialogBodyProps> = {},
): GitPullRequestDialogBodyProps {
  return {
    preparing: false,
    prepareResult: makePrepare(),
    prepareError: null,
    prepareErrorId: null,
    baseBranch: "feat/git-remote-delivery",
    title: "feat: add pull request UI",
    body: "Summary of changes",
    draft: false,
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
    ...overrides,
  };
}

// Renders `GitPullRequestDialogBody` inside I18nextProvider and Dialog root.
async function renderDialog(
  locale: "zh-CN" | "en-US",
  props: GitPullRequestDialogBodyProps,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(
        Dialog,
        { open: true },
        createElement(GitPullRequestDialogBody, props),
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

describe("GitPullRequestDialogBody", () => {
  test("renders existing open PR continuation card without duplicate create form", async () => {
    const existingPr = makePr({
      number: 248,
      title: "feat: existing delivery PR",
      reviewDecision: "changes_requested",
      checksState: "failing",
    });
    const html = await renderDialog(
      "en-US",
      makeProps({
        prepareResult: makePrepare({ existingPullRequest: existingPr }),
      }),
    );

    expect(html).toContain('data-testid="pr-existing-card"');
    expect(html).toContain("#248");
    expect(html).toContain("feat: existing delivery PR");
    expect(html).toContain(i18n.t("pullRequests.reviewChangesRequested"));
    expect(html).toContain(i18n.t("pullRequests.checksFailing"));
    expect(html).toContain('data-testid="pr-existing-view-status"');
    expect(html).toContain('data-testid="pr-existing-open-browser"');
    expect(html).not.toContain('data-testid="pr-create-submit"');
  });

  test("renders gh_not_installed, gh_unauthenticated, gh_permission_denied with Re-check, and unsupported_host downgrade with compare URL", async () => {
    const ghNotInstalledHtml = await renderDialog(
      "zh-CN",
      makeProps({
        prepareResult: makePrepare({
          ready: false,
          unavailableReason: "gh_not_installed",
        }),
      }),
    );
    expect(ghNotInstalledHtml).toContain('data-testid="pr-unavailable-alert"');
    expect(ghNotInstalledHtml).toContain("gh --version");
    expect(ghNotInstalledHtml).toContain('data-testid="pr-recheck-action"');

    const unauthHtml = await renderDialog(
      "en-US",
      makeProps({
        prepareResult: makePrepare({
          ready: false,
          unavailableReason: "gh_unauthenticated",
          host: "github.com",
        }),
      }),
    );
    expect(unauthHtml).toContain("gh auth login");
    expect(unauthHtml).toContain('data-testid="pr-recheck-action"');

    const permHtml = await renderDialog(
      "en-US",
      makeProps({
        prepareResult: makePrepare({
          ready: false,
          unavailableReason: "gh_permission_denied",
          message: "HTTP 403 Forbidden",
        }),
      }),
    );
    expect(permHtml).toContain("gh auth refresh -s repo");
    expect(permHtml).toContain('data-testid="pr-recheck-action"');
    expect(permHtml).toContain(
      'class="wrap-break-word font-mono text-xs text-current"',
    );
    expect(permHtml).not.toContain(
      'class="wrap-break-word font-mono text-xs text-muted-foreground"',
    );

    const unsupportedHtml = await renderDialog(
      "zh-CN",
      makeProps({
        prepareResult: makePrepare({
          ready: false,
          unavailableReason: "unsupported_host",
          forgeKind: "bitbucket",
          host: "bitbucket.org",
          compareUrl:
            "https://bitbucket.org/org/repo/branches/compare/feat%0Dmain",
        }),
      }),
    );
    expect(unsupportedHtml).toContain('data-testid="pr-unsupported-host"');
    expect(unsupportedHtml).toContain('data-testid="pr-open-compare-url"');
    expect(unsupportedHtml).toContain(
      i18n.t("pullRequests.unavailableUnsupportedHostDescription"),
    );
    expect(unsupportedHtml).not.toContain('data-testid="pr-create-submit"');

    const unsupportedNoLinkZhHtml = await renderDialog(
      "zh-CN",
      makeProps({
        prepareResult: makePrepare({
          ready: false,
          unavailableReason: "unsupported_host",
          forgeKind: "unknown",
          host: "local-bare",
          compareUrl: null,
          message: "Remote URL cannot be mapped to a browser compare page.",
        }),
      }),
    );
    expect(unsupportedNoLinkZhHtml).toContain(
      'data-testid="pr-unsupported-host"',
    );
    expect(unsupportedNoLinkZhHtml).not.toContain(
      'data-testid="pr-open-compare-url"',
    );
    expect(unsupportedNoLinkZhHtml).toContain(
      i18n.t("pullRequests.unavailableUnsupportedHostNoLinkDescription"),
    );
    expect(unsupportedNoLinkZhHtml).toContain(
      'class="wrap-break-word font-mono text-xs text-muted-foreground"',
    );
    expect(unsupportedNoLinkZhHtml).not.toContain(
      i18n.t("pullRequests.unavailableUnsupportedHostDescription"),
    );

    const unsupportedNoLinkEnHtml = await renderDialog(
      "en-US",
      makeProps({
        prepareResult: makePrepare({
          ready: false,
          unavailableReason: "unsupported_host",
          forgeKind: "unknown",
          host: "local-bare",
          compareUrl: null,
        }),
      }),
    );
    expect(unsupportedNoLinkEnHtml).toContain(
      'data-testid="pr-unsupported-host"',
    );
    expect(unsupportedNoLinkEnHtml).not.toContain(
      'data-testid="pr-open-compare-url"',
    );
    expect(unsupportedNoLinkEnHtml).toContain(
      i18n.t("pullRequests.unavailableUnsupportedHostNoLinkDescription"),
    );
    expect(unsupportedNoLinkEnHtml).not.toContain(
      i18n.t("pullRequests.unavailableUnsupportedHostDescription"),
    );
  });

  test("renders one-click Push branch first when unpushed or ahead, and blocks when head equals base", async () => {
    const unpushedHtml = await renderDialog(
      "en-US",
      makeProps({
        prepareResult: makePrepare({
          ready: false,
          branchPushed: false,
          aheadCount: 2,
        }),
      }),
    );
    expect(unpushedHtml).toContain('data-testid="pr-branch-not-pushed-alert"');
    expect(unpushedHtml).toContain('data-testid="pr-push-first-action"');
    expect(extractButtonTag(unpushedHtml, "pr-create-submit")).toContain(
      'disabled=""',
    );

    const aheadHtml = await renderDialog(
      "en-US",
      makeProps({
        prepareResult: makePrepare({
          ready: true,
          branchPushed: true,
          aheadCount: 3,
        }),
        onPushAndCreate: () => {},
      }),
    );
    expect(aheadHtml).toContain('data-testid="pr-branch-ahead-alert"');
    expect(aheadHtml).toContain('data-testid="pr-push-first-action"');
    expect(extractButtonTag(aheadHtml, "pr-create-submit")).not.toContain(
      'disabled=""',
    );
    expect(
      extractButtonTag(aheadHtml, "pr-push-and-create-submit"),
    ).not.toContain('disabled=""');
    expect(aheadHtml).toContain("Push &amp; Create PR");

    const headEqBaseHtml = await renderDialog(
      "zh-CN",
      makeProps({
        prepareResult: makePrepare({
          ready: false,
          headBranch: "main",
          defaultBaseBranch: "main",
          headEqualsBase: true,
        }),
        baseBranch: "main",
      }),
    );
    expect(headEqBaseHtml).toContain('data-testid="pr-head-equals-base-alert"');
    expect(extractButtonTag(headEqBaseHtml, "pr-create-submit")).toContain(
      'disabled=""',
    );

    const dualRemoteUnpushedHtml = await renderDialog(
      "en-US",
      makeProps({
        prepareResult: makePrepare({
          ready: true,
          branchPushed: false,
          pushRemoteName: "fork",
          targetRemoteName: "upstream",
          isCrossRepoFork: true,
          headOwner: "contrib",
          headBranch: "main",
          pushedRemoteBranch: null,
          defaultBaseBranch: "main",
          availableTargetRemotes: [
            {
              remoteName: "upstream",
              host: "github.com",
              repositoryKey: "org/repo",
              forgeKind: "github",
              isCrossRepoFork: true,
            },
            {
              remoteName: "fork",
              host: "github.com",
              repositoryKey: "contrib/repo",
              forgeKind: "github",
              isCrossRepoFork: false,
            },
          ],
        }),
        selectedTargetRemote: "upstream",
        baseBranch: "main",
        title: "feat: cross-repo PR",
        onTargetRemoteChange: NOOP,
        onPushAndCreate: NOOP,
      }),
    );
    expect(dualRemoteUnpushedHtml).toContain(
      'data-testid="pr-target-remote-select"',
    );
    expect(dualRemoteUnpushedHtml).toContain("contrib:main");
    expect(dualRemoteUnpushedHtml).not.toContain(
      'data-testid="pr-head-equals-base-alert"',
    );
    expect(
      extractButtonTag(dualRemoteUnpushedHtml, "pr-push-and-create-submit"),
    ).not.toContain('disabled=""');
  });

  test("surfaces behindCount > 0 with warning-surface banner and sync/push guidance in zh-CN and en-US (S2)", async () => {
    const enBehindHtml = await renderDialog(
      "en-US",
      makeProps({
        prepareResult: makePrepare({
          ready: true,
          branchPushed: true,
          aheadCount: 0,
          behindCount: 4,
        }),
      }),
    );
    expect(enBehindHtml).toContain('data-testid="pr-branch-behind-alert"');
    expect(enBehindHtml).toContain("bg-warning-surface");
    expect(enBehindHtml).toContain("text-warning-surface-foreground");
    expect(enBehindHtml).toContain(
      i18n.t("pullRequests.branchBehindTitle", { count: 4 }),
    );
    expect(enBehindHtml).toContain(
      i18n.t("pullRequests.branchBehindDescription"),
    );
    expect(enBehindHtml).toContain('data-testid="pr-behind-push-action"');

    const zhBehindHtml = await renderDialog(
      "zh-CN",
      makeProps({
        prepareResult: makePrepare({
          ready: true,
          branchPushed: true,
          aheadCount: 0,
          behindCount: 2,
        }),
      }),
    );
    expect(zhBehindHtml).toContain('data-testid="pr-branch-behind-alert"');
    expect(zhBehindHtml).toContain(
      i18n.t("pullRequests.branchBehindTitle", { count: 2 }),
    );
  });

  test("renders Draft create form, permission-denied retry/recheck, and post-create success actions", async () => {
    const draftFormHtml = await renderDialog(
      "en-US",
      makeProps({
        draft: true,
        createError: "Insufficient GitHub permissions",
        createErrorCode: "pull_request_permission_denied",
        createErrorId: "err-pr-403",
      }),
    );
    expect(draftFormHtml).toContain('data-testid="pr-base-branch-input"');
    expect(draftFormHtml).toContain("feat/git-remote-delivery");
    expect(draftFormHtml).toContain('data-testid="pr-title-input"');
    expect(draftFormHtml).toContain('data-testid="pr-body-input"');
    expect(draftFormHtml).toContain('data-testid="pr-draft-switch"');
    expect(draftFormHtml).toContain('data-testid="pr-create-error"');
    expect(draftFormHtml).toContain("err-pr-403");
    expect(draftFormHtml).toContain('data-testid="pr-error-recheck-action"');
    expect(draftFormHtml).toContain(i18n.t("pullRequests.createDraftAction"));

    const successResult: CreatePullRequestResult = {
      outcome: "created",
      pullRequest: makePr({ number: 309, isDraft: true, state: "draft" }),
    };
    const successHtml = await renderDialog(
      "zh-CN",
      makeProps({ createResult: successResult }),
    );
    expect(successHtml).toContain('data-testid="pr-create-success"');
    expect(successHtml).toContain("#309");
    expect(successHtml).toContain('data-testid="pr-success-view-status"');
    expect(successHtml).toContain('data-testid="pr-success-open-browser"');

    const staleWithErrorHtml = await renderDialog(
      "en-US",
      makeProps({
        prepareResult: makePrepare({ branchPushed: false }),
        prepareError: "Post-push refresh failed",
        prepareErrorId: "err-post-push",
      }),
    );
    expect(staleWithErrorHtml).toContain('data-testid="pr-prepare-error"');
    expect(staleWithErrorHtml).toContain("err-post-push");
  });

  test("renders GitLab glab blockers (including ported GITLAB_HOST), existing MR !N card, and MR creation success", async () => {
    const glabNotInstalledHtml = await renderDialog(
      "zh-CN",
      makeProps({
        prepareResult: makePrepare({
          ready: false,
          forgeKind: "gitlab",
          host: "gitlab.com",
          unavailableReason: "glab_not_installed",
        }),
      }),
    );
    expect(glabNotInstalledHtml).toContain("glab --version");
    expect(glabNotInstalledHtml).toContain('data-testid="pr-recheck-action"');

    const glabPortedAuthHtml = await renderDialog(
      "en-US",
      makeProps({
        prepareResult: makePrepare({
          ready: false,
          forgeKind: "gitlab",
          host: "gitlab.corp.example:8443",
          unavailableReason: "glab_unauthenticated",
        }),
      }),
    );
    expect(glabPortedAuthHtml).toContain(
      "GITLAB_HOST=gitlab.corp.example:8443 glab auth login",
    );
    expect(glabPortedAuthHtml).toContain('data-testid="pr-recheck-action"');

    const existingMrHtml = await renderDialog(
      "en-US",
      makeProps({
        prepareResult: makePrepare({
          forgeKind: "gitlab",
          host: "gitlab.com",
          repositoryKey: "team/platform/api",
          existingPullRequest: makePr({
            forgeKind: "gitlab",
            host: "gitlab.com",
            repositoryKey: "team/platform/api",
            number: 19,
            url: "https://gitlab.com/team/platform/api/-/merge_requests/19",
            title: "feat: GitLab MR continuation",
          }),
        }),
      }),
    );
    expect(existingMrHtml).toContain('data-testid="pr-existing-card"');
    expect(existingMrHtml).toContain("!19");
    expect(existingMrHtml).not.toContain("#19");

    const createdMrEnHtml = await renderDialog(
      "en-US",
      makeProps({
        prepareResult: makePrepare({
          forgeKind: "gitlab",
          host: "gitlab.com",
          repositoryKey: "team/platform/api",
        }),
        createResult: {
          outcome: "created",
          pullRequest: makePr({
            forgeKind: "gitlab",
            host: "gitlab.com",
            repositoryKey: "team/platform/api",
            number: 27,
            url: "https://gitlab.com/team/platform/api/-/merge_requests/27",
          }),
        },
      }),
    );
    expect(createdMrEnHtml).toContain('data-testid="pr-create-success"');
    expect(createdMrEnHtml).toContain("!27");
    expect(createdMrEnHtml).toContain(
      i18n.t("pullRequests.createSuccessCreatedMrTitle", { number: 27 }),
    );

    const glabErrorRecheckHtml = await renderDialog(
      "zh-CN",
      makeProps({
        prepareResult: makePrepare({
          forgeKind: "gitlab",
          host: "gitlab.com",
        }),
        createError: "glab unauthenticated",
        createErrorCode: "pull_request_glab_unauthenticated",
        createErrorId: "err-glab-auth",
      }),
    );
    expect(glabErrorRecheckHtml).toContain(
      'data-testid="pr-error-recheck-action"',
    );
  });
});
