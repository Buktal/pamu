/**
 * Unit and static-markup tests for `PullRequestStatusPopoverBody`, `PullRequestChecksList`,
 * `PullRequestLinkedThreads`, and `navigateToPullRequestLinkedThread`:
 * verifies PR header metadata, merge-conflict warning tokens, review decision & reviewers,
 * grouped CI checks with default-collapsed completed group & Details links,
 * and linked-thread display + exact `navigationStore.selectThread` navigation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  PullRequestCheck,
  PullRequestLinkedThread,
  PullRequestReviewThread,
  PullRequestSnapshot,
  ThreadPullRequestLink,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  buildAutoFixAllPrompt,
  buildCheckFailurePrompt,
  buildPullRequestCheckLogKey,
  buildReviewThreadPrompt,
  getPullRequestCheckRowKey,
  isMatchingActiveBranchPullRequest,
  navigateToPullRequestLinkedThread,
  PR_AGENT_PROMPT_MAX_CHARS,
  PullRequestStatusPopoverBody,
  type PullRequestStatusPopoverBodyProps,
  resolveAgentDispatchAvailability,
  ThreadPullRequestsPanelBody,
  type ThreadPullRequestsPanelBodyProps,
} from "@/features/workspace/pull-requests";
import { runPullRequestAutoFixAll } from "@/features/workspace/pull-requests/pullRequestAgentActions";
import { createPullRequestStore } from "@/features/workspace/pull-requests/pullRequestStore";
import i18n from "@/i18n";
import { useNavigationStore } from "@/state";

const NOOP = () => {};

// Builds a rich PullRequestSnapshot fixture with reviewers and grouped CI checks.
function makePr(
  overrides: Partial<PullRequestSnapshot> = {},
): PullRequestSnapshot {
  const checks: PullRequestCheck[] = [
    {
      name: "clippy-lint",
      workflowName: "CI",
      status: "failure",
      group: "attention",
      description: "Clippy found 1 warning",
      detailsUrl: "https://github.com/Buktal/pamu/actions/runs/101",
      isRequired: true,
      startedAt: "2026-12-03T09:50:00Z",
      completedAt: "2026-12-03T09:52:00Z",
    },
    {
      name: "desktop-e2e",
      workflowName: "CI",
      status: "in_progress",
      group: "running",
      description: "Running desktop tests",
      detailsUrl: "https://github.com/Buktal/pamu/actions/runs/102",
      isRequired: false,
      startedAt: "2026-12-03T09:51:00Z",
      completedAt: null,
    },
    {
      name: "design-tokens",
      workflowName: "CI",
      status: "success",
      group: "completed",
      description: "All tokens valid",
      detailsUrl: "https://github.com/Buktal/pamu/actions/runs/103",
      isRequired: true,
      startedAt: "2026-12-03T09:50:00Z",
      completedAt: "2026-12-03T09:50:30Z",
    },
  ];

  return {
    forgeKind: "github",
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    number: 114,
    url: "https://github.com/Buktal/pamu/pull/114",
    title: "feat: PR creation dialog and checks popover",
    state: "open",
    isDraft: false,
    headBranch: "feat/pr-panel",
    headOwner: null,
    baseBranch: "feat/git-remote-delivery",
    authorLogin: "Buktal",
    reviewDecision: "changes_requested",
    reviewers: [
      {
        login: "alice",
        name: "Alice",
        state: "approved",
        submittedAt: "2026-12-03T09:40:00Z",
      },
      {
        login: "bob",
        name: null,
        state: "changes_requested",
        submittedAt: "2026-12-03T09:45:00Z",
      },
    ],
    checksState: "failing",
    checks,
    mergeability: "conflicting",
    mergeStateStatus: "DIRTY",
    additions: 412,
    deletions: 38,
    changedFiles: 14,
    updatedAt: "2026-12-03T10:00:00Z",
    fetchedAt: 1_700_000_000_000,
    ...overrides,
  };
}

// Builds default linked threads for testing active/archived/worktree badges and click navigation.
function makeLinkedThreads(): PullRequestLinkedThread[] {
  return [
    {
      threadId: "thread-current",
      workspaceId: "ws-1",
      threadTitle: "Implement PR status popover",
      archived: false,
      worktreePath: "/worktrees/wt-114",
      worktreeBranch: "feat/pr-panel",
      source: "created",
      linkedAt: 1_700_000_000,
      updatedAt: 1_700_000_200,
    },
    {
      threadId: "thread-archived",
      workspaceId: "ws-1",
      threadTitle: "Earlier design notes",
      archived: true,
      worktreePath: null,
      worktreeBranch: null,
      source: "discovered",
      linkedAt: 1_699_999_000,
      updatedAt: 1_699_999_500,
    },
  ];
}

// Builds default props for `PullRequestStatusPopoverBody`.
function makeProps(
  overrides: Partial<PullRequestStatusPopoverBodyProps> = {},
): PullRequestStatusPopoverBodyProps {
  return {
    pullRequest: makePr(),
    refreshing: false,
    showCompletedChecks: false,
    linkedThreads: makeLinkedThreads(),
    linkedThreadsLoading: false,
    linkedThreadsError: null,
    activeThreadId: "thread-current",
    onToggleCompletedChecks: NOOP,
    onRefresh: NOOP,
    onOpenExternalUrl: NOOP,
    onRetryLinkedThreads: NOOP,
    onSelectLinkedThread: NOOP,
    ...overrides,
  };
}

// Renders `PullRequestStatusPopoverBody` in the requested locale.
async function renderPopover(
  locale: "zh-CN" | "en-US",
  props: PullRequestStatusPopoverBodyProps,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(
        TooltipProvider,
        null,
        createElement(PullRequestStatusPopoverBody, props),
      ),
    ),
  );
}

afterEach(async () => {
  resetTestTransports();
  useNavigationStore.setState(useNavigationStore.getInitialState(), true);
  await i18n.changeLanguage("zh-CN");
});

describe("PullRequestStatusPopoverBody", () => {
  test("renders header metadata, merge conflict semantic surface tokens, review decision, and reviewers", async () => {
    const html = await renderPopover("en-US", makeProps());

    expect(html).toContain("#114");
    expect(html).toContain("feat: PR creation dialog and checks popover");
    expect(html).toContain("feat/pr-panel");
    expect(html).toContain("feat/git-remote-delivery");
    expect(html).toContain("+412");
    expect(html).toContain("-38");
    expect(html).toContain('data-testid="pr-status-refresh"');
    expect(html).toContain('data-testid="pr-status-open-browser"');

    // Merge conflict banner pairs warning/destructive surface + surface-foreground tokens.
    expect(html).toContain('data-testid="pr-merge-conflict-alert"');
    expect(html).toContain("bg-warning-surface");
    expect(html).toContain("text-warning-surface-foreground");

    // Review section displays overall verdict + reviewer verdicts.
    expect(html).toContain('data-testid="pr-review-section"');
    expect(html).toContain(i18n.t("pullRequests.reviewChangesRequested"));
    expect(html).toContain("Alice");
    expect(html).toContain("@bob");
  });

  test("groups CI checks into attention, running, and collapsed-by-default completed with Show all / Show less toggle", async () => {
    const collapsedHtml = await renderPopover(
      "en-US",
      makeProps({ showCompletedChecks: false }),
    );
    expect(collapsedHtml).toContain('data-testid="pr-checks-group-attention"');
    expect(collapsedHtml).toContain("clippy-lint");
    expect(collapsedHtml).toContain('data-testid="pr-checks-group-running"');
    expect(collapsedHtml).toContain("desktop-e2e");
    expect(collapsedHtml).toContain('data-testid="pr-checks-completed-toggle"');
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).toContain(
      i18n.t("pullRequests.checksShowAll", { count: 1 }),
    );
    // Completed check row stays hidden while collapsed.
    expect(collapsedHtml).not.toContain("design-tokens");
    // External Details buttons render for visible checks with detailsUrl.
    expect(collapsedHtml).toContain(i18n.t("pullRequests.checksDetailsAction"));

    const expandedHtml = await renderPopover(
      "en-US",
      makeProps({ showCompletedChecks: true }),
    );
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain(i18n.t("pullRequests.checksShowLess"));
    expect(expandedHtml).toContain('data-testid="pr-checks-group-completed"');
    expect(expandedHtml).toContain("design-tokens");
  });

  test("renders linked threads with current-thread highlight, archived badge, and worktree badge", async () => {
    const html = await renderPopover("zh-CN", makeProps());

    expect(html).toContain('data-testid="pr-linked-threads-section"');
    expect(html).toContain('data-testid="pr-linked-thread-thread-current"');
    expect(html).toContain("Implement PR status popover");
    expect(html).toContain(i18n.t("pullRequests.linkedThreadCurrentBadge"));
    expect(html).toContain("feat/pr-panel");
    expect(html).toContain('data-testid="pr-linked-thread-thread-archived"');
    expect(html).toContain("Earlier design notes");
    expect(html).toContain(i18n.t("pullRequests.linkedThreadArchivedBadge"));
  });

  test("navigateToPullRequestLinkedThread selects target thread and workspace via navigationStore", () => {
    useNavigationStore.getState().setActiveView("settings");
    let beforeCalled = false;

    const target: PullRequestLinkedThread = {
      threadId: "thread-target-42",
      workspaceId: "ws-target",
      threadTitle: "Linked feature thread",
      archived: false,
      worktreePath: "/wt/42",
      worktreeBranch: "feat/42",
      source: "linked",
      linkedAt: 1_700_000_000,
      updatedAt: 1_700_000_500,
    };

    navigateToPullRequestLinkedThread(target, {
      onBeforeNavigate: () => {
        beforeCalled = true;
      },
    });

    const nav = useNavigationStore.getState();
    expect(beforeCalled).toBe(true);
    expect(nav.activeView).toBe("home");
    expect(nav.activeThreadId).toBe("thread-target-42");
    expect(nav.activeWorkspaceId).toBe("ws-target");
  });

  test("renders unresolved review threads, expandable failure logs, non-Actions degradation, and guarded agent buttons", async () => {
    const pr = makePr();
    const failingCheck = pr.checks[0];
    if (!failingCheck) throw new Error("expected failing check");
    const expandedKey = getPullRequestCheckRowKey(failingCheck);

    const reviewThreads: PullRequestReviewThread[] = [
      {
        id: "PRRT_99",
        path: "core/runtime/src/lib.rs",
        line: 88,
        originalLine: 88,
        isResolved: false,
        isOutdated: true,
        comments: [
          {
            id: "PRRC_1",
            authorLogin: "alice",
            authorName: "Alice",
            body: "Avoid unwrap here",
            url: "https://github.com/Buktal/pamu/pull/114#discussion_r1",
            createdAt: "2026-12-03T09:55:00Z",
          },
        ],
      },
    ];

    const html = await renderPopover(
      "en-US",
      makeProps({
        pullRequest: pr,
        reviewThreads,
        reviewThreadsTruncated: true,
        expandedCheckKeys: new Set([expandedKey]),
        getCheckLogSlice: () => ({
          loaded: true,
          loading: false,
          error: null,
          result: {
            available: true,
            unavailableReason: null,
            message: null,
            excerpt: "error[E0382]: borrow of moved value",
            truncated: true,
            totalLines: 412,
            runId: 101,
            jobId: 202,
            fetchedAt: 1_700_000_000_000,
          },
        }),
        agentAvailability: resolveAgentDispatchAvailability({
          activeThreadId: "thread-current",
          activeThreadBusy: false,
        }),
        onToggleCheckLog: NOOP,
        onSendReviewThreadToAgent: NOOP,
        onSendCheckToAgent: NOOP,
        onAutoFixAll: NOOP,
      }),
    );

    expect(html).toContain('data-testid="pr-auto-fix-all"');
    expect(html).toContain('data-testid="pr-review-thread-PRRT_99"');
    expect(html).toContain("core/runtime/src/lib.rs:88");
    expect(html).toContain("Avoid unwrap here");
    expect(html).toContain(i18n.t("pullRequests.reviewThreadOutdatedBadge"));
    expect(html).toContain('data-testid="pr-review-thread-send-PRRT_99"');
    expect(html).toContain('data-testid="pr-check-log-excerpt-clippy-lint"');
    expect(html).toContain("error[E0382]: borrow of moved value");
    expect(html).toContain("412");
    expect(html).toContain('data-testid="pr-check-send-clippy-lint"');

    // Non-Actions external check degrades cleanly and busy thread disables agent actions.
    const degradedHtml = await renderPopover(
      "en-US",
      makeProps({
        pullRequest: pr,
        reviewThreads,
        expandedCheckKeys: new Set([expandedKey]),
        getCheckLogSlice: () => ({
          loaded: true,
          loading: false,
          error: null,
          result: {
            available: false,
            unavailableReason: "non_github_actions",
            message: "External check",
            excerpt: null,
            truncated: false,
            totalLines: 0,
            runId: null,
            jobId: null,
            fetchedAt: 1_700_000_000_000,
          },
        }),
        agentAvailability: resolveAgentDispatchAvailability({
          activeThreadId: "thread-current",
          activeThreadBusy: true,
        }),
        onToggleCheckLog: NOOP,
        onSendReviewThreadToAgent: NOOP,
        onSendCheckToAgent: NOOP,
        onAutoFixAll: NOOP,
      }),
    );

    expect(degradedHtml).toContain(
      'data-testid="pr-check-log-unavailable-clippy-lint"',
    );
    expect(degradedHtml).toContain(
      i18n.t("pullRequests.checkLogUnavailableExternal"),
    );
    expect(degradedHtml).toContain("disabled");

    // Idle unloaded slice must render retry affordance instead of an infinite spinner.
    const idleHtml = await renderPopover(
      "en-US",
      makeProps({
        pullRequest: pr,
        expandedCheckKeys: new Set([expandedKey]),
        getCheckLogSlice: () => ({
          loaded: false,
          loading: false,
          error: null,
          result: null,
        }),
        onToggleCheckLog: NOOP,
        onRetryCheckLog: NOOP,
      }),
    );
    expect(idleHtml).toContain('data-testid="pr-check-log-idle-clippy-lint"');
    expect(idleHtml).toContain('data-testid="pr-check-log-retry-clippy-lint"');
    expect(idleHtml).not.toContain(
      'data-testid="pr-check-log-loading-clippy-lint"',
    );
  });

  test("assembles bounded structured prompts for review threads, check failures, and Auto-fix all", () => {
    const pr = makePr();
    const failingCheck = pr.checks[0];
    if (!failingCheck) throw new Error("expected failing check");
    const thread: PullRequestReviewThread = {
      id: "PRRT_1",
      path: "src/main.rs",
      line: 12,
      originalLine: 12,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          id: "PRRC_1",
          authorLogin: "bob",
          authorName: null,
          body: "Handle error path",
          url: "https://github.com/Buktal/pamu/pull/114#discussion_r1",
          createdAt: "2026-12-03T10:00:00Z",
        },
      ],
    };

    const threadPrompt = buildReviewThreadPrompt(pr, thread);
    expect(threadPrompt).toContain("PR #114");
    expect(threadPrompt).toContain("src/main.rs:12");
    expect(threadPrompt).toContain("Handle error path");

    const checkPrompt = buildCheckFailurePrompt(pr, failingCheck, {
      available: true,
      unavailableReason: null,
      message: null,
      excerpt: "clippy warning: unused variable",
      truncated: false,
      totalLines: 1,
      runId: 101,
      jobId: null,
      fetchedAt: 1_700_000_000_000,
    });
    expect(checkPrompt).toContain("clippy-lint");
    expect(checkPrompt).toContain("clippy warning: unused variable");

    const hugeLog = "x".repeat(PR_AGENT_PROMPT_MAX_CHARS + 5_000);
    const logKey = buildPullRequestCheckLogKey(pr, failingCheck);
    const autoFixPrompt = buildAutoFixAllPrompt({
      pr,
      reviewThreads: [thread],
      failingChecks: [failingCheck],
      checkLogsByKey: {
        [logKey]: {
          loaded: true,
          loading: false,
          error: null,
          result: {
            available: true,
            unavailableReason: null,
            message: null,
            excerpt: hugeLog,
            truncated: true,
            totalLines: 999,
            runId: 101,
            jobId: null,
            fetchedAt: 1_700_000_000_000,
          },
        },
      },
    });
    expect(autoFixPrompt.length).toBeLessThanOrEqual(PR_AGENT_PROMPT_MAX_CHARS);
    expect(autoFixPrompt).toContain("Failing CI checks (1)");
    expect(autoFixPrompt).toContain("Unresolved review comments (1)");

    expect(
      resolveAgentDispatchAvailability({
        activeThreadId: null,
        activeThreadBusy: false,
      }),
    ).toEqual({
      disabled: true,
      reasonKey: "pullRequests.sendToAgentDisabledNoThread",
    });
    expect(
      resolveAgentDispatchAvailability({
        activeThreadId: "th-1",
        activeThreadBusy: true,
      }),
    ).toEqual({
      disabled: true,
      reasonKey: "pullRequests.sendToAgentDisabledBusy",
    });
  });

  test("preserves unresolved review threads with omission notices under large failing check matrices", () => {
    const failingChecks: PullRequestCheck[] = Array.from(
      { length: 8 },
      (_, idx) => ({
        name: `check-${idx}`,
        workflowName: "CI",
        status: "failure",
        group: "attention",
        description: `Failure ${idx}`,
        detailsUrl: `https://github.com/Buktal/pamu/actions/runs/${idx}`,
        isRequired: false,
        startedAt: null,
        completedAt: null,
      }),
    );
    const pr = makePr({ checks: failingChecks });
    const checkLogsByKey: PullRequestStatusPopoverBodyProps["getCheckLogSlice"] extends
      | ((check: PullRequestCheck) => infer T)
      | undefined
      ? Record<string, T>
      : never = {};
    for (const check of failingChecks) {
      checkLogsByKey[buildPullRequestCheckLogKey(pr, check)] = {
        loaded: true,
        loading: false,
        error: null,
        result: {
          available: true,
          unavailableReason: null,
          message: null,
          excerpt: "E".repeat(4_000),
          truncated: false,
          totalLines: 100,
          runId: 1,
          jobId: 1,
          fetchedAt: 1,
        },
      };
    }
    const reviewThreads: PullRequestReviewThread[] = Array.from(
      { length: 30 },
      (_, idx) => ({
        id: `PRRT_${idx}`,
        path: `src/file-${idx}.ts`,
        line: idx + 1,
        originalLine: idx + 1,
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: `PRRC_${idx}`,
            authorLogin: "alice",
            authorName: "Alice",
            body: `Review note ${idx} ${"x".repeat(400)}`,
            url: `https://github.com/Buktal/pamu/pull/114#r${idx}`,
            createdAt: "2026-12-03T10:00:00Z",
          },
        ],
      }),
    );

    const prompt = buildAutoFixAllPrompt({
      pr,
      reviewThreads,
      failingChecks,
      checkLogsByKey,
    });
    expect(prompt.length).toBeLessThanOrEqual(PR_AGENT_PROMPT_MAX_CHARS);
    expect(prompt).toContain("Unresolved review comments (30)");
    expect(prompt).toContain("Review note 0");
    expect(prompt).toContain("additional unresolved review comment(s) omitted");
  });

  test("runPullRequestAutoFixAll caps concurrent check-log fetches to 3", async () => {
    const failingChecks: PullRequestCheck[] = Array.from(
      { length: 7 },
      (_, idx) => ({
        name: `job-${idx}`,
        workflowName: "CI",
        status: "failure",
        group: "attention",
        description: null,
        detailsUrl: null,
        isRequired: false,
        startedAt: null,
        completedAt: null,
      }),
    );
    const pr = makePr({ checks: failingChecks });
    let inFlight = 0;
    let peak = 0;
    const sentPrompts: string[] = [];

    const store = createPullRequestStore();
    installTestTransports({
      agent: {
        fetchThreadSnapshot: async () =>
          ({
            thread: {
              id: "th-1",
              archivedAt: null,
              instanceDeleted: false,
              executionRootAvailable: true,
              permissionMode: "auto_edit",
              modelId: "gpt-5",
              reasoningEffort: "medium",
            },
          }) as never,
        sendTurn: async (req) => {
          sentPrompts.push(req.input.prompt);
          return {} as never;
        },
        getPullRequestCheckLog: async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 10));
          inFlight -= 1;
          return {
            available: true,
            unavailableReason: null,
            message: null,
            excerpt: "failure trace",
            truncated: false,
            totalLines: 1,
            runId: 1,
            jobId: 1,
            fetchedAt: 1,
          };
        },
      },
    });

    await runPullRequestAutoFixAll({
      pr,
      activeThreadId: "th-1",
      loadReviewThreads: async () => ({ threads: [] }),
      loadCheckLog: (targetPr, check) =>
        store.getState().loadCheckLog(targetPr, check),
      getCheckLogsByKey: () => store.getState().checkLogsByKey,
    });

    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(0);
    expect(sentPrompts).toHaveLength(1);
  });

  test("runPullRequestAutoFixAll aborts without sending when canDispatch becomes false after async fetch", async () => {
    const failingCheck: PullRequestCheck = {
      name: "job-abort",
      workflowName: "CI",
      status: "failure",
      group: "attention",
      description: null,
      detailsUrl: null,
      isRequired: false,
      startedAt: null,
      completedAt: null,
    };
    const pr = makePr({ checks: [failingCheck] });
    let sendCalls = 0;
    let allowed = true;

    installTestTransports({
      agent: {
        fetchThreadSnapshot: async () =>
          ({
            thread: {
              id: "th-1",
              archivedAt: null,
              instanceDeleted: false,
              permissionMode: "auto_edit",
              modelId: "gpt-5",
              reasoningEffort: "medium",
            },
          }) as never,
        sendTurn: async () => {
          sendCalls += 1;
          return {} as never;
        },
      },
    });

    const dispatched = await runPullRequestAutoFixAll({
      pr,
      activeThreadId: "th-1",
      canDispatch: () => allowed,
      loadReviewThreads: async () => {
        allowed = false;
        return { threads: [] };
      },
      loadCheckLog: async () => null,
      getCheckLogsByKey: () => ({}),
    });

    expect(dispatched).toBe(false);
    expect(sendCalls).toBe(0);
  });
});

// Renders `ThreadPullRequestsPanelBody` in the requested locale.
async function renderThreadPrsPanel(
  locale: "zh-CN" | "en-US",
  props: ThreadPullRequestsPanelBodyProps,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(ThreadPullRequestsPanelBody, props),
    ),
  );
}

describe("ThreadPullRequestsPanelBody", () => {
  const activeLink: ThreadPullRequestLink = {
    threadId: "thread-current",
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    prNumber: 114,
    url: "https://github.com/Buktal/pamu/pull/114",
    title: "feat: PR creation dialog and checks popover",
    state: "open",
    headBranch: "feat/pr-panel",
    baseBranch: "main",
    reviewDecision: "changes_requested",
    checksState: "failing",
    mergeability: "conflicting",
    source: "created",
    linkedAt: 1_700_000_000,
    updatedAt: 1_700_000_500,
  };
  const mergedLink: ThreadPullRequestLink = {
    threadId: "thread-current",
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    prNumber: 98,
    url: "https://github.com/Buktal/pamu/pull/98",
    title: "fix: earlier groundwork PR",
    state: "merged",
    headBranch: "fix/earlier",
    baseBranch: "main",
    reviewDecision: "approved",
    checksState: "passing",
    mergeability: "mergeable",
    source: "discovered",
    linkedAt: 1_699_000_000,
    updatedAt: 1_699_500_000,
  };
  const sampleLinks: ThreadPullRequestLink[] = [activeLink, mergedLink];

  test("renders nothing when thread has zero linked PRs and no error", async () => {
    const html = await renderThreadPrsPanel("en-US", {
      links: [],
      onRefresh: NOOP,
      onOpenExternalUrl: NOOP,
    });
    expect(html).toBe("");
  });

  test("renders all linked PRs with state, review, CI checks, conflict badge, and active-PR jump button", async () => {
    const activePr = makePr({ number: 114 });
    expect(isMatchingActiveBranchPullRequest(activeLink, activePr)).toBe(true);
    expect(isMatchingActiveBranchPullRequest(mergedLink, activePr)).toBe(false);

    const html = await renderThreadPrsPanel("en-US", {
      links: sampleLinks,
      activeBranchPullRequest: activePr,
      onRefresh: NOOP,
      onOpenExternalUrl: NOOP,
      onInspectActivePullRequest: NOOP,
      onAutoFixActivePullRequest: NOOP,
    });

    expect(html).toContain('data-testid="thread-linked-prs-panel"');
    expect(html).toContain('data-testid="thread-linked-pr-card-114"');
    expect(html).toContain('data-testid="thread-linked-pr-card-98"');
    expect(html).toContain("#114");
    expect(html).toContain("#98");
    expect(html).toContain("feat/pr-panel");
    expect(html).toContain("fix/earlier");
    expect(html).toContain(i18n.t("pullRequests.reviewChangesRequested"));
    expect(html).toContain(i18n.t("pullRequests.reviewApproved"));
    expect(html).toContain(i18n.t("pullRequests.checksFailing"));
    expect(html).toContain(i18n.t("pullRequests.checksPassing"));
    expect(html).toContain('data-testid="thread-linked-pr-conflict-114"');
    expect(html).not.toContain('data-testid="thread-linked-pr-conflict-98"');
    expect(html).toContain('data-testid="thread-linked-pr-autofix-114"');
    expect(html).not.toContain('data-testid="thread-linked-pr-autofix-98"');
    expect(html).toContain('data-testid="thread-linked-pr-inspect-114"');
    expect(html).not.toContain('data-testid="thread-linked-pr-inspect-98"');
    expect(html).toContain('data-testid="thread-linked-pr-open-114"');
    expect(html).toContain('data-testid="thread-linked-pr-open-98"');
  });

  test("renders error state with retry action both when empty and when stale cached links exist", async () => {
    const emptyErrHtml = await renderThreadPrsPanel("zh-CN", {
      links: [],
      error: "network error",
      onRefresh: NOOP,
      onOpenExternalUrl: NOOP,
    });
    expect(emptyErrHtml).toContain('data-testid="thread-linked-prs-error"');
    expect(emptyErrHtml).toContain("network error");
    expect(emptyErrHtml).toContain(
      i18n.t("pullRequests.threadLinksErrorTitle"),
    );

    const staleErrHtml = await renderThreadPrsPanel("en-US", {
      links: sampleLinks,
      error: "refresh timed out",
      onRefresh: NOOP,
      onOpenExternalUrl: NOOP,
    });
    expect(staleErrHtml).toContain('data-testid="thread-linked-prs-error"');
    expect(staleErrHtml).toContain("refresh timed out");
    expect(staleErrHtml).toContain('data-testid="thread-linked-pr-card-114"');
    expect(staleErrHtml).toContain('data-testid="thread-linked-pr-card-98"');
  });

  test("renders GitLab MR !N references across popover, agent prompts, and custom-host linked MR cards", async () => {
    const gitlabMr = makePr({
      forgeKind: "gitlab",
      host: "git.corp.example:8443",
      repositoryKey: "team/platform/api",
      number: 19,
      url: "https://git.corp.example:8443/team/platform/api/-/merge_requests/19",
      title: "feat: nested subgroup GitLab MR",
      checks: [
        {
          name: "integration-job",
          workflowName: "downstream-test",
          status: "failure",
          group: "attention",
          description: "Job failed",
          detailsUrl:
            "https://git.corp.example:8443/team/platform/api/-/jobs/802",
          isRequired: true,
          startedAt: "2026-12-03T09:50:00Z",
          completedAt: "2026-12-03T09:52:00Z",
        },
      ],
    });
    const discussion: PullRequestReviewThread = {
      id: "disc-19",
      path: "core/runtime/src/gitlab.rs",
      line: 42,
      originalLine: 42,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          id: "note-1",
          authorLogin: "carol",
          authorName: "Carol",
          body: "Preserve custom port via GITLAB_HOST",
          url: "https://git.corp.example:8443/team/platform/api/-/merge_requests/19#note_1",
          createdAt: "2026-12-03T09:55:00Z",
        },
      ],
    };

    const html = await renderPopover(
      "en-US",
      makeProps({
        pullRequest: gitlabMr,
        reviewThreads: [discussion],
        onAutoFixAll: NOOP,
      }),
    );
    expect(html).toContain("!19");
    expect(html).not.toContain("#19");
    expect(html).toContain("Preserve custom port via GITLAB_HOST");

    const threadPrompt = buildReviewThreadPrompt(gitlabMr, discussion);
    expect(threadPrompt).toContain("MR !19");
    const checkPrompt = buildCheckFailurePrompt(
      gitlabMr,
      gitlabMr.checks[0] as PullRequestCheck,
      null,
    );
    expect(checkPrompt).toContain("MR !19");
    const autoFixPrompt = buildAutoFixAllPrompt({
      pr: gitlabMr,
      reviewThreads: [discussion],
      failingChecks: gitlabMr.checks,
      checkLogsByKey: {},
    });
    expect(autoFixPrompt).toContain("MR !19");

    const gitlabLink: ThreadPullRequestLink = {
      threadId: "thread-current",
      host: "git.corp.example:8443",
      repositoryKey: "team/platform/api",
      prNumber: 19,
      url: "https://git.corp.example:8443/team/platform/api/-/merge_requests/19",
      title: "feat: nested subgroup GitLab MR",
      state: "open",
      headBranch: "feat/pr-panel",
      baseBranch: "main",
      reviewDecision: "changes_requested",
      checksState: "failing",
      mergeability: "mergeable",
      source: "created",
      linkedAt: 1_700_000_000,
      updatedAt: 1_700_000_500,
    };
    const panelHtml = await renderThreadPrsPanel("en-US", {
      links: [gitlabLink],
      activeBranchPullRequest: gitlabMr,
      onRefresh: NOOP,
      onOpenExternalUrl: NOOP,
    });
    expect(panelHtml).toContain("!19");
    expect(panelHtml).not.toContain("#19");
  });
});
