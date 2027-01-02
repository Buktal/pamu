/**
 * Unit tests for managed worktree Home selection, Git branch validation, reusable-worktree
 * filtering, display labeling, creation progress reduction, missing-worktree predicates,
 * and cross-feature window event handoffs (`pamu:open-manage-worktrees` / `pamu:start-thread-in-worktree`).
 */

import { describe, expect, test } from "bun:test";
import type {
  ManagedWorktreeInfo,
  Thread,
  Workspace,
  WorkspaceReference,
  WorktreeCreationRecord,
} from "@pamu/contracts";
import {
  executeHomeNewWorktreeSubmission,
  executeHomePrCheckoutSubmission,
} from "@/features/shell/home/useHomeSubmission";
import { TurnSubmitGuard } from "@/features/threads/submission/turnSubmitGuard";
import { resolveInitialWorktreeSelection } from "@/features/workspace/worktree-creation/useHomeWorktreeState";
import {
  applyCreationProgressRecord,
  buildThreadWorktreeStrategy,
  canRebuildMissingWorktree,
  createDefaultHomeWorktreeSelection,
  filterReusableWorktrees,
  formatPullRequestSelectionTriggerLabel,
  formatWorktreeDisplayLabel,
  isThreadWorktreeMissing,
  isWorktreeToggleEligible,
  type PendingWorktreeCreationState,
  validatePullRequestReferenceInput,
  validateWorktreeCustomBranchName,
} from "@/features/workspace/worktree-creation/worktreeCreationModel";
import { useWorkbenchSyncStore } from "@/state";

// Builds a minimal Workspace fixture for eligibility checks.
function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-1",
    path: "/repos/pamu",
    name: "pamu",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1_000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
    ...overrides,
  };
}

// Builds a minimal ManagedWorktreeInfo fixture for filtering tests.
function makeManagedWorktree(
  overrides: Partial<ManagedWorktreeInfo> = {},
): ManagedWorktreeInfo {
  return {
    workspaceId: "ws-1",
    path: "/data/worktrees/a1b2c3d4/pamu",
    executionPath: "/data/worktrees/a1b2c3d4/pamu",
    executionRootKey: "/data/worktrees/a1b2c3d4/pamu",
    bucket: "a1b2c3d4",
    repoName: "pamu",
    branch: "pamu/a1b2c3d4",
    headOid: "1234567890abcdef",
    mergeBase: "main",
    health: "ready",
    locked: false,
    lockReason: null,
    prunable: false,
    prunableReason: null,
    hasSubmodules: false,
    mergedIntoTarget: false,
    dirty: null,
    probePending: false,
    threads: [],
    activeOperationId: null,
    terminalCount: 0,
    ...overrides,
  };
}

// Builds a minimal Thread fixture for missing-worktree and rebuild checks.
function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    workspaceId: "ws-1",
    workspace: "/repos/pamu",
    worktreePath: "/data/worktrees/a1b2c3d4/pamu",
    worktreeBranch: "pamu/a1b2c3d4",
    executionRootAvailable: true,
    provider: {
      provider: "claude",
      instanceId: "claude",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "claude",
    instanceDisplayName: "Claude Code",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Worktree task",
    isTitleLocked: false,
    nativeSessionId: null,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    importSourceProviderId: null,
    isImportHistoryTruncated: false,
    importedAt: null,
    contextUsage: null,
    isContextUsagePending: false,
    permissionMode: "read_only",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

describe("worktreeCreationModel", () => {
  test("defaults new Home draft selection to disabled and checks local Git eligibility", () => {
    expect(createDefaultHomeWorktreeSelection()).toEqual({ enabled: false });
    expect(isWorktreeToggleEligible(makeWorkspace())).toBe(true);
    expect(isWorktreeToggleEligible(makeWorkspace({ isGitRepo: false }))).toBe(
      false,
    );
    expect(isWorktreeToggleEligible(makeWorkspace({ available: false }))).toBe(
      false,
    );
    expect(isWorktreeToggleEligible(null)).toBe(false);
  });

  test("validates optional custom Git branch names cleanly", () => {
    expect(validateWorktreeCustomBranchName("")).toEqual({
      ok: true,
      branchName: null,
    });
    expect(validateWorktreeCustomBranchName("   ")).toEqual({
      ok: true,
      branchName: null,
    });
    expect(validateWorktreeCustomBranchName("feat/worktree-ui")).toEqual({
      ok: true,
      branchName: "feat/worktree-ui",
    });

    for (const bad of [
      "/leading-slash",
      "trailing-slash/",
      "double//slash",
      "bad..dots",
      "has space",
      "bad~tilde",
      "bad^caret",
      "bad:colon",
      "bad?mark",
      "bad*star",
      "bad[bracket",
      "bad\\backslash",
      "branch.lock",
      "-leading-dash",
      ".leading-dot",
      "ref@{0}",
      "@",
    ]) {
      const result = validateWorktreeCustomBranchName(bad);
      expect(result.ok).toBe(false);
    }

    const tooLong = validateWorktreeCustomBranchName("a".repeat(121));
    expect(tooLong).toEqual({ ok: false, reason: "too_long" });
  });

  test("filters reusable managed worktrees to ready and orphan entries only", () => {
    const list: ManagedWorktreeInfo[] = [
      makeManagedWorktree({ bucket: "11111111", health: "ready" }),
      makeManagedWorktree({ bucket: "22222222", health: "orphan" }),
      makeManagedWorktree({ bucket: "33333333", health: "creating" }),
      makeManagedWorktree({ bucket: "44444444", health: "crash_leftover" }),
      makeManagedWorktree({
        bucket: "55555555",
        health: "missing",
        prunable: true,
      }),
      makeManagedWorktree({
        bucket: "66666666",
        health: "ready",
        prunable: true,
      }),
    ];
    expect(filterReusableWorktrees(list).map((w) => w.bucket)).toEqual([
      "11111111",
      "22222222",
    ]);
  });

  test("formats short `<repoName> · <bucket>` label across POSIX and Windows paths", () => {
    expect(formatWorktreeDisplayLabel("/data/worktrees/a1b2c3d4/pamu")).toBe(
      "pamu · a1b2c3d4",
    );
    expect(
      formatWorktreeDisplayLabel("D:\\Pamu\\worktrees\\deadbeef\\my-repo\\"),
    ).toBe("my-repo · deadbeef");
    expect(formatWorktreeDisplayLabel(null)).toBeNull();
    expect(formatWorktreeDisplayLabel("")).toBeNull();
  });

  test("builds ThreadWorktreeStrategy accurately for all three modes", () => {
    expect(buildThreadWorktreeStrategy({ enabled: false })).toEqual({
      mode: "workspace_root",
    });
    expect(
      buildThreadWorktreeStrategy(
        {
          enabled: true,
          mode: "new",
          startRef: "origin/main",
          branchName: "feat/demo",
        },
        "op-123",
      ),
    ).toEqual({
      mode: "new_worktree",
      operationId: "op-123",
      startRef: "origin/main",
      branchName: "feat/demo",
    });
    expect(
      buildThreadWorktreeStrategy({
        enabled: true,
        mode: "existing",
        worktreePath: "/data/worktrees/a1b2c3d4/pamu",
      }),
    ).toEqual({
      mode: "existing_worktree",
      worktreePath: "/data/worktrees/a1b2c3d4/pamu",
    });
  });

  test("reduces matching WorktreeCreationProgressEvent records without leaking foreign operations", () => {
    const initial: PendingWorktreeCreationState = {
      operationId: "op-1",
      workspace: makeWorkspace(),
      startRef: "main",
      branchName: null,
      promptText: "Implement feature",
      richDraft: null,
      hasDraft: true,
      execution: {
        instanceId: "claude",
        permissionMode: "read_only",
        modelId: null,
        reasoningEffort: null,
      },
      phase: "creating",
      output: "",
      resolvedBranchName: null,
      errorMessage: null,
      errorId: null,
      failureCode: null,
      cancelling: false,
    };

    const foreignRecord: WorktreeCreationRecord = {
      operationId: "op-other",
      workspaceId: "ws-1",
      phase: "failed",
      startRef: "main",
      branchName: "pamu/other",
      worktreePath: null,
      executionPath: null,
      bootstrap: null,
      output: "foreign",
      failureCode: "git_command_failed",
      errorDetail: "nope",
      startedAt: 1,
      updatedAt: 2,
    };
    expect(applyCreationProgressRecord(initial, foreignRecord)).toBe(initial);

    const progressRecord: WorktreeCreationRecord = {
      operationId: "op-1",
      workspaceId: "ws-1",
      phase: "creating",
      startRef: "main",
      branchName: "pamu/a1b2c3d4",
      worktreePath: "/data/worktrees/a1b2c3d4/pamu",
      executionPath: "/data/worktrees/a1b2c3d4/pamu",
      bootstrap: null,
      output: "Preparing worktree (new branch 'pamu/a1b2c3d4')\n",
      failureCode: null,
      errorDetail: null,
      startedAt: 1,
      updatedAt: 3,
    };
    const updated = applyCreationProgressRecord(initial, progressRecord);
    expect(updated.resolvedBranchName).toBe("pamu/a1b2c3d4");
    expect(updated.output).toContain("Preparing worktree");
    expect(updated.phase).toBe("creating");
  });

  test("detects missing worktree and branch-rebuild eligibility accurately", () => {
    const healthyWt = makeThread({ executionRootAvailable: true });
    expect(isThreadWorktreeMissing(healthyWt)).toBe(false);
    expect(canRebuildMissingWorktree(healthyWt)).toBe(false);

    const missingWtWithBranch = makeThread({
      executionRootAvailable: false,
      worktreeBranch: "pamu/a1b2c3d4",
    });
    expect(isThreadWorktreeMissing(missingWtWithBranch)).toBe(true);
    expect(canRebuildMissingWorktree(missingWtWithBranch)).toBe(true);

    const missingWtNoBranch = makeThread({
      executionRootAvailable: false,
      worktreeBranch: null,
    });
    expect(isThreadWorktreeMissing(missingWtNoBranch)).toBe(true);
    expect(canRebuildMissingWorktree(missingWtNoBranch)).toBe(false);

    const mainThreadMissingWorkspace = makeThread({
      worktreePath: null,
      worktreeBranch: null,
      executionRootAvailable: false,
    });
    expect(isThreadWorktreeMissing(mainThreadMissingWorkspace)).toBe(false);
    expect(canRebuildMissingWorktree(mainThreadMissingWorkspace)).toBe(false);
  });
});

describe("worktree handoffs in workbenchSyncStore", () => {
  test("buffers and consumes pendingOpenManageWorktrees once", () => {
    useWorkbenchSyncStore.setState(
      useWorkbenchSyncStore.getInitialState(),
      true,
    );
    const sync = useWorkbenchSyncStore.getState();
    sync.requestOpenManageWorktrees("ws-42");
    const pendingOpen =
      useWorkbenchSyncStore.getState().pendingOpenManageWorktrees;
    expect(pendingOpen?.workspaceId).toBe("ws-42");
    if (!pendingOpen) {
      throw new Error("Expected pendingOpenManageWorktrees to be queued");
    }
    // A stale sequence must not clear a newer request.
    sync.consumePendingOpenManageWorktrees(pendingOpen.seq - 1);
    expect(
      useWorkbenchSyncStore.getState().pendingOpenManageWorktrees?.seq,
    ).toBe(pendingOpen.seq);
    sync.consumePendingOpenManageWorktrees(pendingOpen.seq);
    expect(
      useWorkbenchSyncStore.getState().pendingOpenManageWorktrees,
    ).toBeNull();
  });

  test("buffers and consumes pendingStartInWorktree handoff for target workspace", () => {
    useWorkbenchSyncStore.setState(
      useWorkbenchSyncStore.getInitialState(),
      true,
    );
    const sync = useWorkbenchSyncStore.getState();
    sync.requestStartThreadInWorktree("ws-1", "/data/worktrees/a1b2c3d4/pamu");

    // Non-matching workspace leaves the handoff queued.
    expect(sync.consumePendingStartInWorktree("ws-other")).toBeNull();
    // Matching workspace consumes it once.
    expect(sync.consumePendingStartInWorktree("ws-1")).toBe(
      "/data/worktrees/a1b2c3d4/pamu",
    );
    expect(sync.consumePendingStartInWorktree("ws-1")).toBeNull();

    // Subsequent handoff overwrites and consumes cleanly.
    sync.requestStartThreadInWorktree("ws-2", "/data/worktrees/bbbbbbbb/repo");
    expect(sync.consumePendingStartInWorktree("ws-2")).toBe(
      "/data/worktrees/bbbbbbbb/repo",
    );
  });

  test("resolveInitialWorktreeSelection peeks without clearing pending handoff under StrictMode", () => {
    useWorkbenchSyncStore.setState(
      useWorkbenchSyncStore.getInitialState(),
      true,
    );
    const sync = useWorkbenchSyncStore.getState();
    sync.requestStartThreadInWorktree("ws-strict", "/data/worktrees/1234/repo");

    expect(resolveInitialWorktreeSelection("ws-strict")).toEqual({
      enabled: true,
      mode: "existing",
      worktreePath: "/data/worktrees/1234/repo",
    });
    expect(resolveInitialWorktreeSelection("ws-strict")).toEqual({
      enabled: true,
      mode: "existing",
      worktreePath: "/data/worktrees/1234/repo",
    });
    expect(
      useWorkbenchSyncStore.getState().pendingStartInWorktree?.worktreePath,
    ).toBe("/data/worktrees/1234/repo");
    expect(sync.consumePendingStartInWorktree("ws-strict")).toBe(
      "/data/worktrees/1234/repo",
    );
  });

  test("executeHomeNewWorktreeSubmission blocks double-submit during async reference validation", async () => {
    const guard = new TurnSubmitGuard(() => "turn-wt-1");
    let resolveValidation:
      | ((
          res: import("@/features/threads/composer-editor/annotateReferencesBeforeSubmit").PreSubmitReferenceAnnotationResult,
        ) => void)
      | undefined;
    let validationCalls = 0;
    let creationCalls = 0;
    const submittingStates: boolean[] = [];
    const errors: Array<string | null> = [];
    const workspace = makeWorkspace();
    const ref: WorkspaceReference = {
      relativePath: "src/lib.rs",
      label: "lib.rs",
      kind: "file",
    };

    const runOnce = () =>
      executeHomeNewWorktreeSubmission({
        activeWorkspace: workspace,
        hasDraft: true,
        draft: "Implement feature",
        richDraft: { editorStateJson: "{}", references: [ref] },
        instanceId: "claude",
        permissionMode: "ask",
        modelId: null,
        reasoningEffort: null,
        worktreeSelection: { branchName: "feat/guard-test", startRef: "main" },
        guard,
        editorHandle: null,
        onStartNewWorktreeCreation: () => {
          creationCalls += 1;
        },
        setComposerError: (err) => errors.push(err),
        setIsSubmitting: (next) => submittingStates.push(next),
        messages: {
          customBranchReserved: "reserved",
          customBranchTooLong: "too_long",
          customBranchInvalidChars: "invalid",
        },
        validateReferences: () => {
          validationCalls += 1;
          return new Promise((resolve) => {
            resolveValidation = resolve;
          });
        },
      });

    const first = runOnce();
    const second = runOnce();
    expect(await second).toBe(false);
    expect(validationCalls).toBe(1);
    expect(creationCalls).toBe(0);

    resolveValidation?.({
      references: [ref],
      warningCount: 0,
      validations: [],
    });
    expect(await first).toBe(true);
    expect(creationCalls).toBe(1);
    expect(errors).toEqual([null]);
    expect(submittingStates).toEqual([true, false]);

    // Guard is cleanly released for a subsequent submission.
    const third = runOnce();
    resolveValidation?.({
      references: [ref],
      warningCount: 0,
      validations: [],
    });
    expect(await third).toBe(true);
    expect(creationCalls).toBe(2);
  });

  test("validates and formats PR / MR shorthand and full GitHub/GitLab URLs and guards PR checkout submission", async () => {
    expect(validatePullRequestReferenceInput("#123")).toEqual({
      ok: true,
      reference: "#123",
      kind: "github",
      number: 123,
    });
    expect(validatePullRequestReferenceInput("!45")).toEqual({
      ok: true,
      reference: "!45",
      kind: "gitlab",
      number: 45,
    });
    expect(validatePullRequestReferenceInput("77")).toEqual({
      ok: true,
      reference: "77",
      kind: "number",
      number: 77,
    });
    expect(
      validatePullRequestReferenceInput(
        "https://github.com/org/repo/pull/88/files#diff-1",
      ),
    ).toMatchObject({ ok: true, kind: "github", number: 88 });
    expect(
      validatePullRequestReferenceInput(
        "https://gitlab.corp.internal:8443/team/sub/deep/repo/-/merge_requests/91/diffs",
      ),
    ).toMatchObject({ ok: true, kind: "gitlab", number: 91 });
    expect(validatePullRequestReferenceInput("")).toEqual({
      ok: false,
      reason: "empty",
    });
    for (const invalid of [
      "#0",
      "!0",
      "0",
      "https://github.com/org/repo/issues/12",
      "https://user:pass@github.com/org/repo/pull/12",
      "ftp://github.com/org/repo/pull/12",
      "not a pr ref",
    ]) {
      expect(validatePullRequestReferenceInput(invalid)).toEqual({
        ok: false,
        reason: "invalid",
      });
    }

    expect(formatPullRequestSelectionTriggerLabel("#123")).toBe("PR #123");
    expect(formatPullRequestSelectionTriggerLabel("!45")).toBe("MR !45");
    expect(
      formatPullRequestSelectionTriggerLabel(
        "https://gitlab.com/team/sub/repo/-/merge_requests/9",
      ),
    ).toBe("MR !9");
    expect(formatPullRequestSelectionTriggerLabel("   ")).toBeNull();
    expect(
      buildThreadWorktreeStrategy({
        enabled: true,
        mode: "pr",
        prReference: "#123",
      }),
    ).toEqual({ mode: "workspace_root" });

    const guard = new TurnSubmitGuard(() => "turn-pr-1");
    const launched: Array<{ prReference?: string | null; hasDraft: boolean }> =
      [];
    const errors: Array<string | null> = [];
    const workspace = makeWorkspace();

    const invalidOk = await executeHomePrCheckoutSubmission({
      activeWorkspace: workspace,
      hasDraft: false,
      draft: "",
      richDraft: null,
      instanceId: "claude",
      permissionMode: "ask",
      modelId: null,
      reasoningEffort: null,
      prReference: "bad-ref",
      guard,
      editorHandle: null,
      onStartNewWorktreeCreation: (req) => launched.push(req),
      setComposerError: (err) => errors.push(err),
      setIsSubmitting: () => {},
      messages: {
        prReferenceRequired: "required",
        prReferenceInvalid: "invalid",
      },
    });
    expect(invalidOk).toBe(false);
    expect(errors).toEqual(["invalid"]);
    expect(launched).toHaveLength(0);

    const validOk = await executeHomePrCheckoutSubmission({
      activeWorkspace: workspace,
      hasDraft: false,
      draft: "",
      richDraft: null,
      instanceId: "claude",
      permissionMode: "ask",
      modelId: null,
      reasoningEffort: null,
      prReference: " !45 ",
      guard,
      editorHandle: null,
      onStartNewWorktreeCreation: (req) => launched.push(req),
      setComposerError: (err) => errors.push(err),
      setIsSubmitting: () => {},
      messages: {
        prReferenceRequired: "required",
        prReferenceInvalid: "invalid",
      },
    });
    expect(validOk).toBe(true);
    expect(launched).toEqual([
      expect.objectContaining({
        prReference: "!45",
        hasDraft: false,
        promptText: "",
      }),
    ]);
  });
});
