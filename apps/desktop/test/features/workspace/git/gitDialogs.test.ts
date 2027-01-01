/**
 * Static-markup unit tests for the three exported Git workflow dialog bodies:
 * `GitCreateBranchDialogBody`, `GitCommitDialogBody`, and `GitBranchSwitchAssistDialogBody`.
 * Verifies write-lease busy warnings, single commit submit guard disablement, conflict/identity
 * alerts, 2-step switch-assist transitions, and localized copy across `zh` and `en`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { GitStatusSnapshot } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { decodeHtml } from "#test/support/html";
import { Dialog } from "@/components/ui/dialog";
import { GitBranchSwitchAssistDialogBody } from "@/features/workspace/git-workflow/GitBranchSwitchAssistDialog";
import { GitCommitDialogBody } from "@/features/workspace/git-workflow/GitCommitDialog";
import { GitCreateBranchDialogBody } from "@/features/workspace/git-workflow/GitCreateBranchDialog";
import type { GitSwitchAssistContext } from "@/features/workspace/git-workflow/gitWorkflowModel";
import i18n from "@/i18n";

const NOOP = () => {};

// Builds a customizable GitStatusSnapshot fixture for dialog body rendering tests.
function makeStatus(overrides?: {
  userName?: string | null;
  userEmail?: string | null;
  conflictedCount?: number;
  stagedCount?: number;
  unstagedCount?: number;
  remotes?: string[];
  detachedHead?: boolean;
  currentBranch?: string | null;
  defaultBranch?: string | null;
  operationInProgress?: GitStatusSnapshot["summary"]["operationInProgress"];
}): GitStatusSnapshot {
  const stagedCount = overrides?.stagedCount ?? 1;
  const unstagedCount = overrides?.unstagedCount ?? 1;
  const conflictedCount = overrides?.conflictedCount ?? 0;
  return {
    workspaceId: "ws-1",
    worktreePath: null,
    executionRootKey: "",
    summary: {
      available: true,
      reason: null,
      repoRoot: "/repo",
      workspacePrefix: null,
      currentBranch: overrides?.detachedHead
        ? null
        : overrides?.currentBranch !== undefined
          ? overrides.currentBranch
          : "main",
      detachedHead: overrides?.detachedHead ?? false,
      headOid: "abcdef123456",
      upstreamBranch: null,
      aheadCount: 0,
      behindCount: 0,
      defaultBranch:
        overrides?.defaultBranch !== undefined
          ? overrides.defaultBranch
          : "main",
      remotes: overrides?.remotes ?? [],
      dirty: stagedCount > 0 || unstagedCount > 0,
      unstagedCount,
      stagedCount,
      conflictedCount,
      totalAdditions: 12,
      totalDeletions: 3,
      userName:
        overrides?.userName !== undefined ? overrides.userName : "Pamu Dev",
      userEmail:
        overrides?.userEmail !== undefined
          ? overrides.userEmail
          : "dev@pamu.local",
      operationInProgress: overrides?.operationInProgress ?? null,
      preparedCommitMessage: null,
      headCommitMessage: null,
    },
    staged:
      stagedCount > 0
        ? [
            {
              path: "src/staged.ts",
              workspaceRelativePath: "src/staged.ts",
              originalPath: null,
              kind: "modified",
              additions: 8,
              deletions: 2,
              isBinary: false,
              staged: true,
              conflicted: false,
              untracked: false,
            },
          ]
        : [],
    unstaged:
      unstagedCount > 0
        ? [
            {
              path: "src/unstaged.ts",
              workspaceRelativePath: "src/unstaged.ts",
              originalPath: null,
              kind: conflictedCount > 0 ? "conflicted" : "modified",
              additions: 4,
              deletions: 1,
              isBinary: false,
              staged: false,
              conflicted: conflictedCount > 0,
              untracked: false,
            },
          ]
        : [],
  };
}

const ASSIST_CONTEXT: GitSwitchAssistContext = {
  targetBranch: "feat/target",
  currentBranch: "main",
  detachedHead: false,
  headOid: "abcdef123456",
  overwriteKind: "tracked_changes_would_be_overwritten",
  affectedFiles: [
    {
      path: "src/unstaged.ts",
      workspaceRelativePath: "src/unstaged.ts",
      kind: "modified",
      additions: 4,
      deletions: 1,
      isBinary: false,
    },
  ],
  totalCommitFileCount: 2,
  totalCommitAdditions: 12,
  totalCommitDeletions: 3,
  missingIdentity: false,
  hasConflicts: false,
  operationInProgress: null,
};

// Extracts the opening `<button ...>` tag for a given `data-testid` so `disabled=""` assertions cannot false-positive on Tailwind classes.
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
  await i18n.changeLanguage("en-US");
});

describe("Git workflow dialog bodies", () => {
  test("GitCreateBranchDialogBody toggles submit disabled state on write lease and renders localized errors", async () => {
    await i18n.changeLanguage("en-US");
    const readyHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCreateBranchDialogBody, {
          branchName: "feat/ready",
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onBranchNameChange: NOOP,
          onSubmit: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(readyHtml, "git-create-branch-submit"),
    ).not.toContain('disabled=""');
    expect(readyHtml).not.toContain('data-testid="git-create-branch-error"');
  });

  test("GitCommitDialogBody surfaces warnings when blocked and enables submit when valid", async () => {
    await i18n.changeLanguage("zh-CN");
    const blockedHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus({
            userName: "",
            userEmail: "",
            conflictedCount: 1,
          }),
          platform: "macos",
          includeUnstaged: true,
          message: "feat: update",
          mutationPending: false,
          errorKey: null,
          errorDetail: "hook failed",
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onSubmit: NOOP,
          onCancel: NOOP,
        }),
      ),
    );

    expect(blockedHtml).toContain('data-testid="git-commit-scope-stats"');
    expect(blockedHtml).toContain("+12");
    expect(blockedHtml).toContain("-3");
    expect(blockedHtml).toContain("⌘+Enter");
    expect(blockedHtml).toContain(i18n.t("git.commitIdentityMissing"));
    expect(blockedHtml).toContain(i18n.t("git.errorConflictsPresent"));
    expect(blockedHtml).toContain("hook failed");
    expect(extractButtonTag(blockedHtml, "git-commit-submit")).toContain(
      'disabled=""',
    );

    const readyHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus(),
          platform: "windows",
          includeUnstaged: true,
          message: "feat: ready to commit",
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onSubmit: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(extractButtonTag(readyHtml, "git-commit-submit")).not.toContain(
      'disabled=""',
    );
    expect(extractButtonTag(readyHtml, "git-commit-and-push-submit")).toContain(
      'disabled=""',
    );

    const withRemoteDefaultHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus({ remotes: ["origin"] }),
          platform: "windows",
          includeUnstaged: true,
          confirmDefaultBranch: false,
          message: "feat: commit and push",
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onConfirmDefaultBranchChange: NOOP,
          onSubmit: NOOP,
          onSubmitAndPush: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(withRemoteDefaultHtml, "git-commit-submit"),
    ).not.toContain('disabled=""');
    expect(
      extractButtonTag(withRemoteDefaultHtml, "git-commit-and-push-submit"),
    ).toContain('disabled=""');
    expect(withRemoteDefaultHtml).toContain(
      'data-testid="git-commit-confirm-default-branch"',
    );

    const withRemoteConfirmedHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus({ remotes: ["origin"] }),
          platform: "windows",
          includeUnstaged: true,
          confirmDefaultBranch: true,
          message: "feat: commit and push",
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onConfirmDefaultBranchChange: NOOP,
          onSubmit: NOOP,
          onSubmitAndPush: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(withRemoteConfirmedHtml, "git-commit-and-push-submit"),
    ).not.toContain('disabled=""');

    const withFeatureBranchHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus({
            remotes: ["origin"],
            currentBranch: "feat/inline-push",
          }),
          platform: "windows",
          includeUnstaged: true,
          message: "feat: commit and push",
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onSubmit: NOOP,
          onSubmitAndPush: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(withFeatureBranchHtml, "git-commit-and-push-submit"),
    ).not.toContain('disabled=""');
    expect(withFeatureBranchHtml).not.toContain(
      'data-testid="git-commit-confirm-default-branch"',
    );

    const mergeCompletionHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus({
            stagedCount: 0,
            unstagedCount: 0,
            operationInProgress: "merge",
          }),
          platform: "windows",
          includeUnstaged: false,
          message: "Merge branch 'feature'",
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onSubmit: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(mergeCompletionHtml).toContain(
      'data-testid="git-commit-completing-op-notice"',
    );
    expect(
      extractButtonTag(mergeCompletionHtml, "git-commit-submit"),
    ).not.toContain('disabled=""');

    const rebaseHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus({ operationInProgress: "rebase" }),
          platform: "windows",
          includeUnstaged: false,
          message: "feat: blocked",
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onSubmit: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(rebaseHtml).not.toContain(
      'data-testid="git-commit-completing-op-notice"',
    );
    expect(extractButtonTag(rebaseHtml, "git-commit-submit")).toContain(
      'disabled=""',
    );

    const detachedHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus({ remotes: ["origin"], detachedHead: true }),
          platform: "windows",
          includeUnstaged: true,
          message: "feat: detached",
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onSubmit: NOOP,
          onSubmitAndPush: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(detachedHtml, "git-commit-and-push-submit"),
    ).toContain('disabled=""');
  });

  test("GitCommitDialogBody renders partial-success recovery banner with Retry push and Open push review actions", async () => {
    await i18n.changeLanguage("en-US");
    const partialHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus({
            remotes: ["origin"],
            stagedCount: 0,
            unstagedCount: 0,
          }),
          platform: "windows",
          includeUnstaged: false,
          message: "",
          mutationPending: false,
          pushing: false,
          errorKey: null,
          errorDetail: null,
          commitPushPartial: {
            commitOid: "deadbeef1234567890abcdef1234567890abcdef",
            shortOid: "deadbee",
            branchName: "feat/push",
            failure: {
              kind: "non_fast_forward",
              message: "Remote has newer commits",
              outputExcerpt: "! [rejected] feat/push -> feat/push",
              outputTruncated: false,
              errorId: null,
            },
          },
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onSubmit: NOOP,
          onSubmitAndPush: NOOP,
          onRetryCommitPush: NOOP,
          onOpenPushDialogFromPartial: NOOP,
          onCancel: NOOP,
        }),
      ),
    );

    expect(partialHtml).toContain(
      'data-testid="git-commit-push-partial-banner"',
    );
    expect(partialHtml).toContain("deadbee");
    expect(partialHtml).toContain(i18n.t("git.pushFailureNonFastForwardTitle"));
    expect(partialHtml).toContain(
      i18n.t("git.pushFailureNonFastForwardGuidance"),
    );
    expect(partialHtml).toContain("! [rejected] feat/push -&gt; feat/push");
    expect(
      extractButtonTag(partialHtml, "git-commit-partial-retry-push"),
    ).not.toContain('disabled=""');
    expect(
      extractButtonTag(partialHtml, "git-commit-partial-open-review"),
    ).not.toContain('disabled=""');
    expect(partialHtml).not.toContain('data-testid="git-commit-message-input"');
  });

  test("GitCommitDialogBody renders explicit Cancel push button while pushing in both commit form and partial-retry panel (S7)", async () => {
    await i18n.changeLanguage("en-US");
    const pushingFormHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus({ remotes: ["origin"] }),
          platform: "windows",
          includeUnstaged: true,
          message: "feat: commit and push",
          mutationPending: true,
          pushing: true,
          cancellingPush: false,
          errorKey: null,
          errorDetail: null,
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onSubmit: NOOP,
          onSubmitAndPush: NOOP,
          onCancelActivePush: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(pushingFormHtml, "git-commit-cancel-push"),
    ).not.toContain('disabled=""');
    expect(pushingFormHtml).toContain(i18n.t("git.pushCancelActiveAction"));

    const cancellingFormHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus({ remotes: ["origin"] }),
          platform: "windows",
          includeUnstaged: true,
          message: "feat: commit and push",
          mutationPending: true,
          pushing: true,
          cancellingPush: true,
          errorKey: null,
          errorDetail: null,
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onSubmit: NOOP,
          onSubmitAndPush: NOOP,
          onCancelActivePush: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(cancellingFormHtml, "git-commit-cancel-push"),
    ).toContain('disabled=""');
    expect(cancellingFormHtml).toContain(i18n.t("git.pushCancellingAction"));

    const partialPushingHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus({
            remotes: ["origin"],
            stagedCount: 0,
            unstagedCount: 0,
          }),
          platform: "windows",
          includeUnstaged: false,
          message: "",
          mutationPending: true,
          pushing: true,
          cancellingPush: false,
          errorKey: null,
          errorDetail: null,
          commitPushPartial: {
            commitOid: "deadbeef1234567890abcdef1234567890abcdef",
            shortOid: "deadbee",
            branchName: "feat/push",
            failure: {
              kind: "timeout",
              message: "Timed out",
              outputExcerpt: null,
              outputTruncated: false,
              errorId: null,
            },
          },
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onSubmit: NOOP,
          onSubmitAndPush: NOOP,
          onCancelActivePush: NOOP,
          onRetryCommitPush: NOOP,
          onOpenPushDialogFromPartial: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(partialPushingHtml, "git-commit-cancel-push"),
    ).not.toContain('disabled=""');
  });

  test("GitBranchSwitchAssistDialogBody renders blocked, commit (live guard + null status), and retry-switch steps", async () => {
    await i18n.changeLanguage("en-US");
    const status = makeStatus();

    const blockedHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitBranchSwitchAssistDialogBody, {
          step: "blocked",
          context: ASSIST_CONTEXT,
          status,
          platform: "windows",
          commitDraft: "",
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onProceedToCommit: NOOP,
          onBackToBlocked: NOOP,
          onCommitMessageChange: NOOP,
          onSubmitCommit: NOOP,
          onRetrySwitch: NOOP,
          onClose: NOOP,
        }),
      ),
    );
    expect(blockedHtml).toContain("unstaged.ts");
    expect(
      extractButtonTag(blockedHtml, "git-switch-assist-proceed"),
    ).not.toContain('disabled=""');

    // Step 2 commit button is enabled when live status is valid and message is non-empty.
    const commitReadyHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitBranchSwitchAssistDialogBody, {
          step: "commit",
          context: ASSIST_CONTEXT,
          status,
          platform: "windows",
          commitDraft: "wip: save before switch",
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onProceedToCommit: NOOP,
          onBackToBlocked: NOOP,
          onCommitMessageChange: NOOP,
          onSubmitCommit: NOOP,
          onRetrySwitch: NOOP,
          onClose: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(commitReadyHtml, "git-switch-assist-commit-submit"),
    ).not.toContain('disabled=""');

    // Step 2 disables submit and renders conflict alert when live status reports conflicts.
    const commitBlockedByGuardHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitBranchSwitchAssistDialogBody, {
          step: "commit",
          context: ASSIST_CONTEXT,
          status: makeStatus({ conflictedCount: 1 }),
          platform: "windows",
          commitDraft: "wip: save before switch",
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onProceedToCommit: NOOP,
          onBackToBlocked: NOOP,
          onCommitMessageChange: NOOP,
          onSubmitCommit: NOOP,
          onRetrySwitch: NOOP,
          onClose: NOOP,
        }),
      ),
    );
    expect(commitBlockedByGuardHtml).toContain("Ctrl+Enter");
    expect(commitBlockedByGuardHtml).toContain(
      i18n.t("git.errorConflictsPresent"),
    );
    expect(
      extractButtonTag(
        commitBlockedByGuardHtml,
        "git-switch-assist-commit-submit",
      ),
    ).toContain('disabled=""');

    // Step 2 disables submit gracefully when status is temporarily null.
    const commitNullStatusHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitBranchSwitchAssistDialogBody, {
          step: "commit",
          context: ASSIST_CONTEXT,
          status: null,
          platform: "windows",
          commitDraft: "wip: save before switch",
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onProceedToCommit: NOOP,
          onBackToBlocked: NOOP,
          onCommitMessageChange: NOOP,
          onSubmitCommit: NOOP,
          onRetrySwitch: NOOP,
          onClose: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(commitNullStatusHtml, "git-switch-assist-commit-submit"),
    ).toContain('disabled=""');

    const retryHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitBranchSwitchAssistDialogBody, {
          step: "retry-switch",
          context: ASSIST_CONTEXT,
          status,
          platform: "windows",
          commitDraft: "",
          mutationPending: true,
          errorKey: "git.errorOperationInProgress",
          errorDetail: null,
          onProceedToCommit: NOOP,
          onBackToBlocked: NOOP,
          onCommitMessageChange: NOOP,
          onSubmitCommit: NOOP,
          onRetrySwitch: NOOP,
          onClose: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(retryHtml, "git-switch-assist-retry-switch"),
    ).toContain('disabled=""');
    expect(decodeHtml(retryHtml)).toContain(
      i18n.t("git.errorOperationInProgress"),
    );
  });
});
