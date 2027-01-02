/**
 * Unit tests for Git conflict-to-Agent prompt builders, bounds/truncation invariants,
 * active-thread availability guards, and active-thread dispatch verification.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { ThreadSnapshot } from "@pamu/contracts";
import {
  installFakeTauriBridge,
  resetTauriBridge,
} from "#test/support/fakeTauriBridge";
import { resetTestTransports } from "#test/support/transportHarness";
import { threadProjectionStore } from "@/agent/projection";
import {
  buildWorkingTreeConflictPrompt,
  buildWorktreeMergeConflictPrompt,
  dispatchGitConflictPromptToActiveThread,
  extractConflictedPathsFromStatus,
  GIT_CONFLICT_PROMPT_MAX_CHARS,
  MAX_CONFLICT_FILES_IN_PROMPT,
  resolveConflictAgentDispatchAvailability,
} from "@/features/workspace/delivery/gitConflictAgentActions";
import { useNavigationStore, useThreadActivityStore } from "@/state";

afterEach(() => {
  resetTauriBridge();
  resetTestTransports();
  threadProjectionStore.getState().reset();
  useNavigationStore.setState({ activeThreadId: null });
  useThreadActivityStore.setState({
    runningThreadIds: {},
    pendingApprovalThreadIds: {},
  });
});

describe("gitConflictAgentActions", () => {
  test("extracts deduplicated conflicted paths across unstaged and staged lists", () => {
    const paths = extractConflictedPathsFromStatus({
      unstaged: [
        {
          path: "src/a.ts",
          workspaceRelativePath: "src/a.ts",
          originalPath: null,
          kind: "conflicted",
          staged: false,
          conflicted: true,
          untracked: false,
          isBinary: false,
          additions: 0,
          deletions: 0,
        },
        {
          path: "src/b.ts",
          workspaceRelativePath: "src/b.ts",
          originalPath: null,
          kind: "modified",
          staged: false,
          conflicted: false,
          untracked: false,
          isBinary: false,
          additions: 1,
          deletions: 0,
        },
      ],
      staged: [
        {
          path: "src/a.ts",
          workspaceRelativePath: "src/a.ts",
          originalPath: null,
          kind: "conflicted",
          staged: true,
          conflicted: true,
          untracked: false,
          isBinary: false,
          additions: 0,
          deletions: 0,
        },
        {
          path: "src/c.ts",
          workspaceRelativePath: null,
          originalPath: null,
          kind: "conflicted",
          staged: true,
          conflicted: true,
          untracked: false,
          isBinary: false,
          additions: 0,
          deletions: 0,
        },
      ],
    });
    expect(paths).toEqual(["src/a.ts", "src/c.ts"]);
  });

  test("caps conflict file list at MAX_CONFLICT_FILES_IN_PROMPT and bounds total prompt length", () => {
    const manyFiles = Array.from(
      { length: MAX_CONFLICT_FILES_IN_PROMPT + 7 },
      (_, idx) => `src/file-${idx}.ts`,
    );
    const prompt = buildWorkingTreeConflictPrompt({
      operationInProgress: "rebase",
      currentBranch: "feat/demo",
      conflictedFiles: manyFiles,
    });
    expect(prompt).toContain("rebase conflicts");
    expect(prompt).toContain("`feat/demo`");
    expect(prompt).toContain("src/file-0.ts");
    expect(prompt).toContain("and 7 more conflicted file(s)");
    expect(prompt).not.toContain(`src/file-${MAX_CONFLICT_FILES_IN_PROMPT}.ts`);
    expect(prompt.length).toBeLessThanOrEqual(GIT_CONFLICT_PROMPT_MAX_CHARS);

    const hugePaths = Array.from(
      { length: 50 },
      (_, idx) => `${"segment/".repeat(60)}file-${idx}.ts`,
    );
    const bounded = buildWorktreeMergeConflictPrompt({
      sourceBranch: "feat/wt",
      targetBranch: "main",
      strategy: "squash",
      worktreePath: "/wt/feat",
      mainRepoPath: "/repos/pamu",
      conflictFiles: hugePaths,
    });
    expect(bounded.length).toBeLessThanOrEqual(GIT_CONFLICT_PROMPT_MAX_CHARS);
    expect(bounded).toContain("[...truncated to fit prompt budget]");
    expect(bounded).toContain("squash");
    expect(bounded).toContain("/repos/pamu");
  });

  test("evaluates availability guards across missing, read-only, busy, dispatching, worktree-root, and idle states", () => {
    expect(
      resolveConflictAgentDispatchAvailability({
        activeThreadId: null,
        activeThreadBusy: false,
      }),
    ).toEqual({
      disabled: true,
      reasonKey: "git.conflictAgentDisabledNoThread",
    });

    expect(
      resolveConflictAgentDispatchAvailability({
        activeThreadId: "t-1",
        activeThreadBusy: false,
        threadWritable: true,
        activeThreadWorkspaceId: "ws-a",
        targetWorkspaceId: "ws-b",
      }),
    ).toEqual({
      disabled: true,
      reasonKey: "git.conflictAgentDisabledWrongWorkspace",
    });

    expect(
      resolveConflictAgentDispatchAvailability({
        activeThreadId: "t-1",
        activeThreadBusy: false,
        threadWritable: true,
        activeThreadWorkspaceId: "ws-a",
        targetWorkspaceId: "ws-a",
        activeThreadWorktreePath: "/wt/deadbeef/repo",
        requireMainWorkspaceRoot: true,
      }),
    ).toEqual({
      disabled: true,
      reasonKey: "git.conflictAgentDisabledWorktreeThread",
    });

    expect(
      resolveConflictAgentDispatchAvailability({
        activeThreadId: "t-1",
        activeThreadBusy: false,
        threadWritable: true,
        activeThreadWorkspaceId: "ws-a",
        targetWorkspaceId: "ws-a",
        activeThreadWorktreePath: null,
        requireMainWorkspaceRoot: true,
      }),
    ).toEqual({ disabled: false, reasonKey: null });

    expect(
      resolveConflictAgentDispatchAvailability({
        activeThreadId: "t-1",
        activeThreadBusy: false,
        threadWritable: undefined,
        activeThreadWorkspaceId: null,
        targetWorkspaceId: "ws-a",
        activeThreadWorktreePath: undefined,
        requireMainWorkspaceRoot: true,
      }),
    ).toEqual({ disabled: false, reasonKey: null });

    expect(
      resolveConflictAgentDispatchAvailability({
        activeThreadId: "t-1",
        activeThreadBusy: false,
        threadWritable: false,
      }),
    ).toEqual({
      disabled: true,
      reasonKey: "git.conflictAgentDisabledReadOnly",
    });

    expect(
      resolveConflictAgentDispatchAvailability({
        activeThreadId: "t-1",
        activeThreadBusy: true,
        threadWritable: true,
      }),
    ).toEqual({
      disabled: true,
      reasonKey: "git.conflictAgentDisabledBusy",
    });

    expect(
      resolveConflictAgentDispatchAvailability({
        activeThreadId: "t-1",
        activeThreadBusy: false,
        threadWritable: true,
        dispatching: true,
      }),
    ).toEqual({ disabled: true, reasonKey: null });

    expect(
      resolveConflictAgentDispatchAvailability({
        activeThreadId: "t-1",
        activeThreadBusy: false,
        threadWritable: true,
      }),
    ).toEqual({ disabled: false, reasonKey: null });
  });

  test("dispatches conflict prompt to an idle writable active thread, blocks busy threads, and enforces main workspace root when required", async () => {
    const idleSnapshot = {
      thread: {
        id: "t-1",
        workspaceId: "ws-1",
        workspace: "/repos/pamu",
        worktreePath: null,
        archivedAt: null,
        instanceDeleted: false,
        executionRootAvailable: true,
        permissionMode: "auto_edit",
        modelId: "o3",
        reasoningEffort: "medium",
      },
      turns: [],
      requests: [],
    } as unknown as ThreadSnapshot;

    const worktreeSnapshot = {
      thread: {
        id: "t-wt",
        workspaceId: "ws-1",
        workspace: "/repos/pamu",
        worktreePath: "/wt/deadbeef/pamu",
        archivedAt: null,
        instanceDeleted: false,
        executionRootAvailable: true,
        permissionMode: "auto_edit",
        modelId: "o3",
        reasoningEffort: "medium",
      },
      turns: [],
      requests: [],
    } as unknown as ThreadSnapshot;

    const fake = installFakeTauriBridge({
      handlers: {
        agent_snapshot: (args) => {
          const threadId = (args as { threadId?: string } | undefined)
            ?.threadId;
          return threadId === "t-wt" ? worktreeSnapshot : idleSnapshot;
        },
        agent_send: () => undefined,
      },
    });
    useNavigationStore.setState({ activeThreadId: "t-wt" });

    // Merge-back handoff MUST reject a worktree thread (`worktreePath !== null`).
    const rejectedWorktree = await dispatchGitConflictPromptToActiveThread({
      prompt: "Merge conflict in a.ts",
      fallbackError: "failed",
      targetWorkspaceId: "ws-1",
      requireMainWorkspaceRoot: true,
    });
    expect(rejectedWorktree).toBe(false);
    expect(fake.invokes.map((i) => i.command)).toEqual(["agent_snapshot"]);

    // Main-repository thread (`worktreePath === null`) succeeds.
    useNavigationStore.setState({ activeThreadId: "t-1" });
    const ok = await dispatchGitConflictPromptToActiveThread({
      prompt: "Resolve conflict in a.ts",
      fallbackError: "failed",
      targetWorkspaceId: "ws-1",
      requireMainWorkspaceRoot: true,
    });
    expect(ok).toBe(true);
    expect(fake.invokes.map((i) => i.command)).toEqual([
      "agent_snapshot",
      "agent_snapshot",
      "agent_send",
    ]);
    const sendCall = fake.invokes[2];
    expect(sendCall?.args).toMatchObject({
      threadId: "t-1",
      input: {
        prompt: "Resolve conflict in a.ts",
        permissionMode: "auto_edit",
        modelId: "o3",
        reasoningEffort: "medium",
      },
    });

    useThreadActivityStore.setState({ runningThreadIds: { "t-1": true } });
    const blocked = await dispatchGitConflictPromptToActiveThread({
      prompt: "Blocked",
      fallbackError: "busy",
    });
    expect(blocked).toBe(false);
    expect(fake.invokes).toHaveLength(3);
  });
});
