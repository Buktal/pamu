/**
 * Unit tests for pure Git workflow domain logic (`gitWorkflowModel`).
 * Covers visibility guards, branch filtering/sorting, detached HEAD labels,
 * switch-assist conflict resolution, and commit scope/validation rules.
 */
import { describe, expect, test } from "bun:test";
import type {
  GitBranchMutationResult,
  GitChangeEntry,
  GitLocalBranch,
  GitStatusSnapshot,
  GitStatusSummary,
} from "@pamu/contracts";
import {
  buildCombinedChangedFiles,
  buildSwitchAssistContext,
  computeCommitScopeSummary,
  countUniqueChangedFiles,
  evaluateCommitSubmitGuard,
  filterAndSortLocalBranches,
  hasGitIdentity,
  isGitWorkflowAvailable,
  isSwitchAssistOverwriteKind,
  resolveBranchMutationErrorKey,
  resolveDefaultIncludeUnstaged,
  resolveGitBranchLabel,
} from "@/features/workspace/git-workflow/gitWorkflowModel";

// Creates a customizable GitStatusSummary fixture for domain unit tests.
function makeSummary(
  overrides: Partial<GitStatusSummary> = {},
): GitStatusSummary {
  return {
    available: true,
    reason: null,
    repoRoot: "/repo",
    workspacePrefix: null,
    currentBranch: "main",
    detachedHead: false,
    headOid: "abcdef1234567890abcdef1234567890abcdef12",
    upstreamBranch: null,
    aheadCount: 0,
    behindCount: 0,
    defaultBranch: "main",
    remotes: [],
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
    ...overrides,
  };
}

// Creates a customizable GitChangeEntry fixture for domain unit tests.
function makeEntry(
  overrides: Partial<GitChangeEntry> & Pick<GitChangeEntry, "path" | "kind">,
): GitChangeEntry {
  return {
    workspaceRelativePath: overrides.path,
    originalPath: null,
    additions: 5,
    deletions: 2,
    isBinary: false,
    staged: false,
    conflicted: overrides.kind === "conflicted",
    untracked: overrides.kind === "untracked",
    ...overrides,
  };
}

// Creates a customizable GitStatusSnapshot fixture for domain unit tests.
function makeSnapshot(params?: {
  summary?: Partial<GitStatusSummary>;
  staged?: GitChangeEntry[];
  unstaged?: GitChangeEntry[];
}): GitStatusSnapshot {
  const staged = params?.staged ?? [];
  const unstaged = params?.unstaged ?? [];
  const summary = makeSummary({
    stagedCount: staged.length,
    unstagedCount: unstaged.length,
    conflictedCount: unstaged.filter((e) => e.conflicted).length,
    dirty: staged.length > 0 || unstaged.length > 0,
    totalAdditions: [...staged, ...unstaged].reduce(
      (sum, entry) => sum + entry.additions,
      0,
    ),
    totalDeletions: [...staged, ...unstaged].reduce(
      (sum, entry) => sum + entry.deletions,
      0,
    ),
    ...params?.summary,
  });
  return {
    workspaceId: "ws-1",
    worktreePath: null,
    executionRootKey: "",
    summary,
    staged,
    unstaged,
  };
}

describe("gitWorkflowModel", () => {
  test("visibility guards hide Git workflow controls for non-Git folders and git_unavailable", () => {
    expect(isGitWorkflowAvailable(null)).toBe(false);
    expect(
      isGitWorkflowAvailable(
        makeSnapshot({
          summary: { available: false, reason: "not_repository" },
        }),
      ),
    ).toBe(false);
    expect(
      isGitWorkflowAvailable(
        makeSnapshot({
          summary: { available: false, reason: "git_unavailable" },
        }),
      ),
    ).toBe(false);
    expect(
      isGitWorkflowAvailable(
        makeSnapshot({
          summary: { available: false, reason: "workspace_unavailable" },
        }),
      ),
    ).toBe(false);
    expect(isGitWorkflowAvailable(makeSnapshot())).toBe(true);
  });

  test("resolves branch label cleanly for attached branches and detached HEAD with short SHA", () => {
    expect(
      resolveGitBranchLabel(makeSummary({ currentBranch: "feat/git-ui" })),
    ).toEqual({
      label: "feat/git-ui",
      isDetached: false,
      shortOid: "abcdef1",
    });

    expect(
      resolveGitBranchLabel(
        makeSummary({
          currentBranch: null,
          detachedHead: true,
          headOid: "9876543210fedcba",
        }),
      ),
    ).toEqual({
      label: "9876543",
      isDetached: true,
      shortOid: "9876543",
    });

    expect(resolveGitBranchLabel(null)).toEqual({
      label: "",
      isDetached: false,
      shortOid: null,
    });
  });

  test("filters local branches case-insensitively and sorts current-first then by recent commit timestamp", () => {
    const branches: GitLocalBranch[] = [
      {
        name: "release/v1",
        isCurrent: false,
        headOid: "111",
        lastCommitTimestamp: 1_000,
      },
      {
        name: "feat/Alpha",
        isCurrent: false,
        headOid: "222",
        lastCommitTimestamp: 5_000,
      },
      {
        name: "main",
        isCurrent: true,
        headOid: "333",
        lastCommitTimestamp: 2_000,
      },
      {
        name: "feat/beta",
        isCurrent: false,
        headOid: "444",
        lastCommitTimestamp: 5_000,
      },
    ];

    expect(filterAndSortLocalBranches(branches, "").map((b) => b.name)).toEqual(
      ["main", "feat/Alpha", "feat/beta", "release/v1"],
    );

    expect(
      filterAndSortLocalBranches(branches, "FEAT/").map((b) => b.name),
    ).toEqual(["feat/Alpha", "feat/beta"]);

    expect(
      filterAndSortLocalBranches(branches, "alpha").map((b) => b.name),
    ).toEqual(["feat/Alpha"]);

    expect(filterAndSortLocalBranches(branches, "nonexistent")).toEqual([]);
  });

  test("deduplicates files appearing in both staged and unstaged lists while aggregating line stats", () => {
    const snapshot = makeSnapshot({
      staged: [
        makeEntry({
          path: "src/app.ts",
          kind: "modified",
          staged: true,
          additions: 10,
          deletions: 2,
        }),
        makeEntry({
          path: "src/only-staged.ts",
          kind: "added",
          staged: true,
          additions: 4,
          deletions: 0,
        }),
      ],
      unstaged: [
        makeEntry({
          path: "src/app.ts",
          kind: "modified",
          staged: false,
          additions: 3,
          deletions: 1,
        }),
        makeEntry({
          path: "src/new.ts",
          kind: "untracked",
          untracked: true,
          additions: 7,
          deletions: 0,
        }),
      ],
    });

    expect(countUniqueChangedFiles(snapshot)).toBe(3);

    const combined = buildCombinedChangedFiles(snapshot);
    expect(combined.map((item) => item.path)).toEqual([
      "src/app.ts",
      "src/new.ts",
      "src/only-staged.ts",
    ]);
    expect(combined[0]).toMatchObject({
      path: "src/app.ts",
      additions: 13,
      deletions: 3,
      preferredScope: "unstaged",
    });
    expect(combined[2]).toMatchObject({
      path: "src/only-staged.ts",
      additions: 4,
      deletions: 0,
      preferredScope: "staged",
    });
  });

  test("builds switch-assist context for overwrite conflicts and maps localized error keys", () => {
    expect(
      isSwitchAssistOverwriteKind("tracked_changes_would_be_overwritten"),
    ).toBe(true);
    expect(
      isSwitchAssistOverwriteKind("untracked_changes_would_be_overwritten"),
    ).toBe(true);
    expect(isSwitchAssistOverwriteKind("conflicts_present")).toBe(false);

    const status = makeSnapshot({
      summary: {
        currentBranch: "feat/old",
        userName: null,
        userEmail: null,
      },
      unstaged: [
        makeEntry({
          path: "src/conflict.ts",
          kind: "modified",
          additions: 8,
          deletions: 3,
        }),
        makeEntry({
          path: "src/other.ts",
          kind: "untracked",
          additions: 2,
          deletions: 0,
        }),
      ],
    });

    const overwriteResult: GitBranchMutationResult = {
      ok: false,
      kind: "tracked_changes_would_be_overwritten",
      branchName: "main",
      created: false,
      didChange: false,
      affectedPaths: ["src/conflict.ts", "src/extra-unlisted.ts"],
      message: "Local changes would be overwritten.",
      detail: null,
      summary: status.summary,
    };

    const assist = buildSwitchAssistContext({
      targetBranch: "main",
      result: overwriteResult,
      status,
    });

    expect(assist).not.toBeNull();
    expect(assist?.targetBranch).toBe("main");
    expect(assist?.currentBranch).toBe("feat/old");
    expect(assist?.overwriteKind).toBe("tracked_changes_would_be_overwritten");
    expect(assist?.missingIdentity).toBe(true);
    expect(assist?.affectedFiles).toHaveLength(2);
    expect(assist?.affectedFiles[0]).toMatchObject({
      path: "src/conflict.ts",
      additions: 8,
      deletions: 3,
    });
    expect(assist?.affectedFiles[1]).toMatchObject({
      path: "src/extra-unlisted.ts",
      kind: "modified",
      additions: 0,
      deletions: 0,
    });
    expect(assist?.totalCommitFileCount).toBe(2);
    expect(assist?.totalCommitAdditions).toBe(10);
    expect(assist?.totalCommitDeletions).toBe(3);

    expect(resolveBranchMutationErrorKey("conflicts_present")).toBe(
      "git.errorConflictsPresent",
    );
    expect(resolveBranchMutationErrorKey("operation_in_progress")).toBe(
      "git.errorOperationInProgress",
    );
    expect(resolveBranchMutationErrorKey("branch_in_other_worktree")).toBe(
      "git.errorBranchInOtherWorktree",
    );
    expect(resolveBranchMutationErrorKey("invalid_branch_name")).toBe(
      "git.errorInvalidBranchName",
    );
    expect(resolveBranchMutationErrorKey("branch_already_exists")).toBe(
      "git.errorBranchAlreadyExists",
    );
    expect(resolveBranchMutationErrorKey("target_branch_not_found")).toBe(
      "git.errorTargetBranchNotFound",
    );
  });

  test("resolves deterministic default includeUnstaged and exact scope summary for stagedOnly vs includeUnstaged", () => {
    const mixedStatus = makeSnapshot({
      staged: [
        makeEntry({
          path: "src/a.ts",
          kind: "modified",
          staged: true,
          additions: 10,
          deletions: 4,
        }),
      ],
      unstaged: [
        makeEntry({
          path: "src/a.ts",
          kind: "modified",
          staged: false,
          additions: 2,
          deletions: 1,
        }),
        makeEntry({
          path: "src/b.ts",
          kind: "untracked",
          additions: 5,
          deletions: 0,
        }),
      ],
    });

    // When both staged and unstaged exist, default to staged-only (false).
    expect(resolveDefaultIncludeUnstaged(mixedStatus)).toBe(false);

    // When staged is empty and only unstaged exists, default to includeUnstaged (true).
    const unstagedOnly = makeSnapshot({
      unstaged: [makeEntry({ path: "src/b.ts", kind: "modified" })],
    });
    expect(resolveDefaultIncludeUnstaged(unstagedOnly)).toBe(true);

    // When clean, default to false.
    expect(resolveDefaultIncludeUnstaged(makeSnapshot())).toBe(false);

    // Scope summary differs cleanly between includeUnstaged=false and includeUnstaged=true.
    expect(computeCommitScopeSummary(mixedStatus, false)).toEqual({
      fileCount: 1,
      totalAdditions: 10,
      totalDeletions: 4,
      stagedCount: 1,
      unstagedCount: 2,
      hasUnstaged: true,
    });
    expect(computeCommitScopeSummary(mixedStatus, true)).toEqual({
      fileCount: 2,
      totalAdditions: 17,
      totalDeletions: 5,
      stagedCount: 1,
      unstagedCount: 2,
      hasUnstaged: true,
    });
  });

  test("evaluates commit submit guards for empty message, zero files, missing identity, conflicts, and write lease", () => {
    const validStatus = makeSnapshot({
      staged: [makeEntry({ path: "src/a.ts", kind: "modified", staged: true })],
    });

    expect(hasGitIdentity(validStatus.summary)).toBe(true);
    expect(
      evaluateCommitSubmitGuard({
        status: validStatus,
        includeUnstaged: false,
        message: "feat: commit staged file",
        pending: false,
      }),
    ).toEqual({ canSubmit: true, blockReason: null });

    // Whitespace-only message blocked.
    expect(
      evaluateCommitSubmitGuard({
        status: validStatus,
        includeUnstaged: false,
        message: "   \n  ",
        pending: false,
      }),
    ).toEqual({ canSubmit: false, blockReason: "empty_message" });

    // Zero files in selected scope (only unstaged exists, includeUnstaged=false) blocked.
    const unstagedOnly = makeSnapshot({
      unstaged: [makeEntry({ path: "src/u.ts", kind: "modified" })],
    });
    expect(
      evaluateCommitSubmitGuard({
        status: unstagedOnly,
        includeUnstaged: false,
        message: "feat: msg",
        pending: false,
      }),
    ).toEqual({ canSubmit: false, blockReason: "no_changes" });

    // Missing Git user.name / user.email blocked.
    const missingIdentity = makeSnapshot({
      summary: { userName: "", userEmail: "dev@pamu.local" },
      staged: [makeEntry({ path: "src/a.ts", kind: "modified", staged: true })],
    });
    expect(hasGitIdentity(missingIdentity.summary)).toBe(false);
    expect(
      evaluateCommitSubmitGuard({
        status: missingIdentity,
        includeUnstaged: false,
        message: "feat: msg",
        pending: false,
      }),
    ).toEqual({ canSubmit: false, blockReason: "missing_identity" });

    // Unresolved conflicts blocked.
    const conflicted = makeSnapshot({
      unstaged: [makeEntry({ path: "src/c.ts", kind: "conflicted" })],
    });
    expect(
      evaluateCommitSubmitGuard({
        status: conflicted,
        includeUnstaged: true,
        message: "feat: msg",
        pending: false,
      }),
    ).toEqual({ canSubmit: false, blockReason: "conflicts_present" });
  });

  test("allows zero-diff completion commit for merge, cherry_pick, and revert while blocking rebase, bisect, and conflicts", () => {
    for (const op of ["merge", "cherry_pick", "revert"] as const) {
      const cleanOp = makeSnapshot({
        summary: { operationInProgress: op },
      });
      expect(
        evaluateCommitSubmitGuard({
          status: cleanOp,
          includeUnstaged: false,
          message: `Complete ${op}`,
          pending: false,
        }),
      ).toEqual({ canSubmit: true, blockReason: null });

      const conflictedOp = makeSnapshot({
        summary: { operationInProgress: op, conflictedCount: 1 },
      });
      expect(
        evaluateCommitSubmitGuard({
          status: conflictedOp,
          includeUnstaged: false,
          message: `Complete ${op}`,
          pending: false,
        }),
      ).toEqual({ canSubmit: false, blockReason: "conflicts_present" });
    }

    for (const op of ["rebase", "bisect"] as const) {
      const blockedOp = makeSnapshot({
        summary: { operationInProgress: op },
      });
      expect(
        evaluateCommitSubmitGuard({
          status: blockedOp,
          includeUnstaged: false,
          message: `Blocked ${op}`,
          pending: false,
        }),
      ).toEqual({ canSubmit: false, blockReason: "operation_in_progress" });
    }
  });
});
