/**
 * Unit tests for pure pull-request domain projection helpers (`pullRequestModel.ts`):
 * state/draft badge mapping, review decision & reviewer verdict badges, grouped CI check
 * ordering/collapsing, unavailable-reason recovery guidance, and create-PR submit guards.
 */
import { describe, expect, test } from "bun:test";
import {
  PR_CACHE_TTL_MS,
  type PreparePullRequestResult,
  type PullRequestCheck,
  type PullRequestSnapshot,
  type PullRequestUnavailableReason,
} from "@pamu/contracts";
import {
  evaluatePullRequestCreateGuard,
  evaluatePullRequestPushAndCreateGuard,
  formatPullRequestBranchRange,
  formatPullRequestRef,
  groupPullRequestChecks,
  isPullRequestHeadEqualBase,
  resolveCheckStatusMeta,
  resolveChecksStateMeta,
  resolvePullRequestForgeKind,
  resolvePullRequestStateMeta,
  resolveReviewDecisionMeta,
  resolveReviewerStateMeta,
  resolveUnavailableGuidance,
} from "@/features/workspace/pull-requests";
import i18n from "@/i18n";

// Builds a minimal PullRequestCheck fixture for grouping and status tests.
function makeCheck(
  overrides: Partial<PullRequestCheck> &
    Pick<PullRequestCheck, "name" | "status" | "group">,
): PullRequestCheck {
  return {
    workflowName: null,
    description: null,
    detailsUrl: "https://github.com/Buktal/pamu/actions/runs/1",
    isRequired: false,
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
}

// Builds a baseline ready PreparePullRequestResult fixture for guard tests.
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
    suggestedTitle: "feat: add PR review panel",
    suggestedBody: "",
    compareUrl: "https://github.com/Buktal/pamu/compare/main...feat/pr-panel",
    ghVersion: "2.65.0",
    ghAccount: "Buktal",
    ...overrides,
  };
}

// Builds a minimal PullRequestSnapshot fixture for guard tests.
function makePr(
  overrides: Partial<PullRequestSnapshot> = {},
): PullRequestSnapshot {
  return {
    forgeKind: "github",
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    number: 114,
    url: "https://github.com/Buktal/pamu/pull/114",
    title: "feat: PR UI",
    state: "open",
    isDraft: false,
    headBranch: "feat/pr-panel",
    headOwner: null,
    baseBranch: "main",
    authorLogin: "Buktal",
    reviewDecision: "review_required",
    reviewers: [],
    checksState: "pending",
    checks: [],
    mergeability: "mergeable",
    mergeStateStatus: "CLEAN",
    additions: 100,
    deletions: 12,
    changedFiles: 6,
    updatedAt: "2026-12-03T10:00:00Z",
    fetchedAt: 1700000000,
    ...overrides,
  };
}

describe("pullRequestModel", () => {
  test("consumes the Rust-sourced 60-second PR cache TTL constant from @pamu/contracts", () => {
    expect(PR_CACHE_TTL_MS).toBe(60_000);
  });

  test("maps PR lifecycle states and draft flag to semantic badge tones and valid i18n keys", () => {
    const open = resolvePullRequestStateMeta("open", false);
    const openDraft = resolvePullRequestStateMeta("open", true);
    const draft = resolvePullRequestStateMeta("draft", true);
    const merged = resolvePullRequestStateMeta("merged", false);
    const closed = resolvePullRequestStateMeta("closed", false);

    expect(open.tone).toBe("success");
    expect(openDraft.tone).toBe("neutral");
    expect(draft.tone).toBe("neutral");
    expect(merged.tone).toBe("info");
    expect(closed.tone).toBe("destructive");

    for (const meta of [open, openDraft, draft, merged, closed]) {
      expect(i18n.exists(meta.labelKey)).toBe(true);
    }
  });

  test("maps review decisions, reviewer verdicts, and CI check states to semantic tones", () => {
    expect(resolveReviewDecisionMeta("approved").tone).toBe("success");
    expect(resolveReviewDecisionMeta("changes_requested").tone).toBe(
      "destructive",
    );
    expect(resolveReviewDecisionMeta("review_required").tone).toBe("warning");
    expect(resolveReviewDecisionMeta("none").tone).toBe("neutral");

    expect(resolveReviewerStateMeta("approved").tone).toBe("success");
    expect(resolveReviewerStateMeta("changes_requested").tone).toBe(
      "destructive",
    );
    expect(resolveReviewerStateMeta("pending").tone).toBe("warning");
    expect(resolveReviewerStateMeta("commented").tone).toBe("info");
    expect(resolveReviewerStateMeta("dismissed").tone).toBe("neutral");

    expect(resolveChecksStateMeta("passing").tone).toBe("success");
    expect(resolveChecksStateMeta("failing").tone).toBe("destructive");
    expect(resolveChecksStateMeta("pending").tone).toBe("warning");
    expect(resolveChecksStateMeta("none").tone).toBe("neutral");

    expect(resolveCheckStatusMeta("failure").tone).toBe("destructive");
    expect(resolveCheckStatusMeta("action_required").tone).toBe("warning");
    expect(resolveCheckStatusMeta("in_progress").tone).toBe("warning");
    expect(resolveCheckStatusMeta("success").tone).toBe("success");
    expect(resolveCheckStatusMeta("skipped").tone).toBe("neutral");
  });

  test("groups CI checks into attention, running, and collapsible completed with deterministic priority order", () => {
    const checks: PullRequestCheck[] = [
      makeCheck({ name: "lint", status: "success", group: "completed" }),
      makeCheck({ name: "build", status: "queued", group: "running" }),
      makeCheck({
        name: "cancel-job",
        status: "cancelled",
        group: "attention",
      }),
      makeCheck({
        name: "unit-tests",
        status: "failure",
        group: "attention",
        isRequired: true,
      }),
      makeCheck({ name: "e2e", status: "in_progress", group: "running" }),
      makeCheck({ name: "docs", status: "skipped", group: "completed" }),
    ];

    const grouped = groupPullRequestChecks(checks);
    expect(grouped.attention.map((c) => c.name)).toEqual([
      "unit-tests",
      "cancel-job",
    ]);
    expect(grouped.running.map((c) => c.name)).toEqual(["e2e", "build"]);
    expect(grouped.completed.map((c) => c.name)).toEqual(["lint", "docs"]);
    expect(grouped.totalCount).toBe(6);
    expect(grouped.attentionCount).toBe(2);
    expect(grouped.runningCount).toBe(2);
    expect(grouped.completedCount).toBe(2);
    expect(grouped.canCollapseCompleted).toBe(true);
  });

  test("provides actionable recovery guidance and local CLI commands for every unavailable reason", () => {
    const reasons: PullRequestUnavailableReason[] = [
      "gh_not_installed",
      "gh_unauthenticated",
      "glab_not_installed",
      "glab_unauthenticated",
      "gh_permission_denied",
      "unsupported_host",
      "no_remote",
      "detached_head",
      "not_repository",
      "gh_timeout",
      "gh_failed",
    ];

    for (const reason of reasons) {
      const guidance = resolveUnavailableGuidance(reason, "github.com");
      expect(i18n.exists(guidance.titleKey)).toBe(true);
      expect(i18n.exists(guidance.descriptionKey)).toBe(true);
    }

    const enterpriseAuth = resolveUnavailableGuidance(
      "gh_unauthenticated",
      "github.corp.example",
    );
    expect(enterpriseAuth.commandHint).toContain(
      "--hostname github.corp.example",
    );
    expect(enterpriseAuth.canRecheck).toBe(true);

    const unsupported = resolveUnavailableGuidance(
      "unsupported_host",
      "bitbucket.org",
      "https://bitbucket.org/org/repo/branches/compare/feat%0Dmain",
    );
    expect(unsupported.showCompareLink).toBe(true);
    expect(unsupported.descriptionKey).toBe(
      "pullRequests.unavailableUnsupportedHostDescription",
    );
    expect(i18n.exists(unsupported.descriptionKey)).toBe(true);

    const unsupportedNoLink = resolveUnavailableGuidance(
      "unsupported_host",
      "internal.git",
      null,
    );
    expect(unsupportedNoLink.showCompareLink).toBe(false);
    expect(unsupportedNoLink.descriptionKey).toBe(
      "pullRequests.unavailableUnsupportedHostNoLinkDescription",
    );
    expect(i18n.exists(unsupportedNoLink.descriptionKey)).toBe(true);

    const unsupportedBlankLink = resolveUnavailableGuidance(
      "unsupported_host",
      "internal.git",
      "   ",
    );
    expect(unsupportedBlankLink.showCompareLink).toBe(false);
  });

  test("evaluates create-PR submit guard across all blocking and ready states", () => {
    expect(
      evaluatePullRequestCreateGuard({
        prepare: makePrepareResult(),
        baseBranch: "main",
        title: "feat: PR UI",
        preparing: false,
        creating: false,
      }),
    ).toEqual({ canSubmit: true, blockReason: null });

    expect(
      evaluatePullRequestCreateGuard({
        prepare: makePrepareResult({ existingPullRequest: makePr() }),
        baseBranch: "main",
        title: "feat: PR UI",
        preparing: false,
        creating: false,
      }),
    ).toEqual({ canSubmit: false, blockReason: "existing_pr" });

    expect(
      evaluatePullRequestCreateGuard({
        prepare: makePrepareResult({ branchPushed: false, ready: false }),
        baseBranch: "main",
        title: "feat: PR UI",
        preparing: false,
        creating: false,
      }),
    ).toEqual({ canSubmit: false, blockReason: "branch_not_pushed" });

    expect(
      evaluatePullRequestCreateGuard({
        prepare: makePrepareResult({
          headBranch: "main",
          headEqualsBase: true,
        }),
        baseBranch: "main",
        title: "feat: PR UI",
        preparing: false,
        creating: false,
      }),
    ).toEqual({ canSubmit: false, blockReason: "head_equals_base" });

    // Dynamic base-branch edit matching headBranch also blocks immediately.
    expect(
      evaluatePullRequestCreateGuard({
        prepare: makePrepareResult({ headBranch: "feat/pr-panel" }),
        baseBranch: "feat/pr-panel",
        title: "feat: PR UI",
        preparing: false,
        creating: false,
      }),
    ).toEqual({ canSubmit: false, blockReason: "head_equals_base" });

    expect(
      evaluatePullRequestCreateGuard({
        prepare: makePrepareResult(),
        baseBranch: "main",
        title: "   ",
        preparing: false,
        creating: false,
      }),
    ).toEqual({ canSubmit: false, blockReason: "empty_title" });

    expect(formatPullRequestBranchRange("feat/pr-panel", "main")).toBe(
      "feat/pr-panel → main",
    );
  });

  test("allows cross-repo fork main -> main and gates inline Push & Create PR accurately", () => {
    const forkPrepare = makePrepareResult({
      isCrossRepoFork: true,
      headOwner: "contributor",
      headBranch: "main",
      defaultBaseBranch: "main",
      headEqualsBase: false,
      branchPushed: false,
      pushRemoteName: "fork",
      targetRemoteName: "upstream",
      ready: true,
    });
    expect(isPullRequestHeadEqualBase(forkPrepare, "main")).toBe(false);
    expect(
      evaluatePullRequestPushAndCreateGuard({
        prepare: forkPrepare,
        baseBranch: "main",
        title: "feat: fork fix",
        preparing: false,
        creating: false,
        pushingBeforeCreate: false,
      }),
    ).toBe(true);
    expect(
      evaluatePullRequestCreateGuard({
        prepare: { ...forkPrepare, branchPushed: true },
        baseBranch: "main",
        title: "feat: fork fix",
        preparing: false,
        creating: false,
      }),
    ).toEqual({ canSubmit: true, blockReason: null });
    expect(
      evaluatePullRequestPushAndCreateGuard({
        prepare: forkPrepare,
        baseBranch: "main",
        title: "   ",
        preparing: false,
        creating: false,
        pushingBeforeCreate: false,
      }),
    ).toBe(false);
  });

  test("evaluates head == base against pushedRemoteBranch on renamed same-repo upstreams", () => {
    const renamed = makePrepareResult({
      isCrossRepoFork: false,
      headBranch: "main",
      pushedRemoteBranch: "feat-x",
      defaultBaseBranch: "main",
      headEqualsBase: false,
    });
    expect(isPullRequestHeadEqualBase(renamed, "main")).toBe(false);
    expect(isPullRequestHeadEqualBase(renamed, "feat-x")).toBe(true);
  });

  test("formats GitLab MR !N references, infers custom-domain GitLab URLs, and builds glab recovery commands", () => {
    expect(formatPullRequestRef(114, "github")).toBe("#114");
    expect(formatPullRequestRef(19, "gitlab")).toBe("!19");

    expect(
      resolvePullRequestForgeKind({
        forgeKind: "gitlab",
        host: "git.corp.example",
        url: "https://git.corp.example/org/app/-/merge_requests/19",
      }),
    ).toBe("gitlab");
    expect(
      resolvePullRequestForgeKind({
        host: "git.corp.example:8443",
        url: "https://git.corp.example:8443/org/sub/app/-/merge_requests/19",
      }),
    ).toBe("gitlab");
    expect(
      resolvePullRequestForgeKind({
        host: "gitlab.com",
        url: "https://gitlab.com/org/app/-/merge_requests/19",
      }),
    ).toBe("gitlab");
    expect(
      resolvePullRequestForgeKind({
        host: "github.com",
        url: "https://github.com/Buktal/pamu/pull/114",
      }),
    ).toBe("github");

    const glabNotInstalled = resolveUnavailableGuidance(
      "glab_not_installed",
      "gitlab.com",
      null,
      "gitlab",
    );
    expect(glabNotInstalled.commandHint).toBe(
      "glab --version && glab auth login",
    );
    expect(glabNotInstalled.canRecheck).toBe(true);
    expect(i18n.exists(glabNotInstalled.titleKey)).toBe(true);
    expect(i18n.exists(glabNotInstalled.descriptionKey)).toBe(true);

    const glabCloudAuth = resolveUnavailableGuidance(
      "glab_unauthenticated",
      "gitlab.com",
      null,
      "gitlab",
    );
    expect(glabCloudAuth.commandHint).toBe("glab auth login");

    const glabSelfHostedAuth = resolveUnavailableGuidance(
      "glab_unauthenticated",
      "gitlab.corp.example",
      null,
      "gitlab",
    );
    expect(glabSelfHostedAuth.commandHint).toBe(
      "glab auth login --hostname gitlab.corp.example",
    );

    const glabPortedAuth = resolveUnavailableGuidance(
      "glab_unauthenticated",
      "gitlab.corp.example:8443",
      null,
      "gitlab",
    );
    expect(glabPortedAuth.commandHint).toBe(
      "GITLAB_HOST=gitlab.corp.example:8443 glab auth login",
    );

    const glabPerm = resolveUnavailableGuidance(
      "gh_permission_denied",
      "gitlab.corp.example:8443",
      null,
      "gitlab",
    );
    expect(glabPerm.commandHint).toBe(
      "GITLAB_HOST=gitlab.corp.example:8443 glab auth status",
    );
    expect(glabPerm.titleKey).toBe(
      "pullRequests.unavailableGlabPermissionDeniedTitle",
    );

    const glabTimeout = resolveUnavailableGuidance(
      "gh_timeout",
      "gitlab.com",
      null,
      "gitlab",
    );
    expect(glabTimeout.titleKey).toBe(
      "pullRequests.unavailableGlabTimeoutTitle",
    );
  });
});
