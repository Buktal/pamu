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
  PullRequestSnapshot,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  navigateToPullRequestLinkedThread,
  PullRequestStatusPopoverBody,
  type PullRequestStatusPopoverBodyProps,
} from "@/features/workspace/pull-requests";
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
    host: "github.com",
    repositoryKey: "Buktal/pamu",
    number: 114,
    url: "https://github.com/Buktal/pamu/pull/114",
    title: "feat: PR creation dialog and checks popover",
    state: "open",
    isDraft: false,
    headBranch: "feat/pr-panel",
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
  useNavigationStore.getState().reset();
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
});
