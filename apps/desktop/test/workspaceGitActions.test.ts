/**
 * Unit tests for W5.6a high-frequency local Git actions (discard, stash push/pop,
 * fetch, and fast-forward pull) on `createWorkspaceGitStore`.
 */

import { describe, expect, test } from "bun:test";
import type { GitStatusSnapshot } from "@pamu/contracts";
import {
  createWorkspaceGitStore,
  type WorkspaceGitTransport,
} from "@/features/workspace/git/workspaceGitStore";
import { createWorkspaceWriteLeaseStore } from "@/features/workspace/git/writeLeaseStore";

function makeSnapshot(
  overrides?: Partial<GitStatusSnapshot>,
): GitStatusSnapshot {
  return {
    workspaceId: "ws-1",
    worktreePath: null,
    executionRootKey: "ws-1",
    summary: {
      available: true,
      reason: null,
      repoRoot: "/repo",
      workspacePrefix: null,
      currentBranch: "main",
      detachedHead: false,
      headOid: "abc1234",
      upstreamBranch: "origin/main",
      defaultBranch: "main",
      remotes: ["origin"],
      aheadCount: 0,
      behindCount: 0,
      dirty: false,
      stagedCount: 0,
      unstagedCount: 0,
      conflictedCount: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      userName: "Test User",
      userEmail: "test@example.com",
      operationInProgress: null,
      writeLeaseBusy: false,
    },
    unstaged: [],
    staged: [],
    ...overrides,
  };
}

describe("W5.6a local Git discard/stash/fetch/pull store actions", () => {
  test("executes discard, stash push/pop, fetch, and pull and updates store snapshot", async () => {
    const calls: string[] = [];
    const transport: WorkspaceGitTransport = {
      getGitStatus: async () => makeSnapshot(),
      getGitDiff: async () => {
        throw new Error("unused");
      },
      stageGitFiles: async () => makeSnapshot(),
      unstageGitFiles: async () => makeSnapshot(),
      discardGitFiles: async ({ paths }) => {
        calls.push(`discard:${paths.join(",")}`);
        return makeSnapshot();
      },
      stashPushGitChanges: async ({ includeUntracked }) => {
        calls.push(`stash-push:${String(includeUntracked)}`);
        return makeSnapshot();
      },
      stashPopGitChanges: async () => {
        calls.push("stash-pop");
        return makeSnapshot();
      },
      fetchGitRemote: async () => {
        calls.push("fetch");
        return makeSnapshot({
          summary: {
            ...makeSnapshot().summary,
            behindCount: 2,
          },
        });
      },
      pullGitRemote: async () => {
        calls.push("pull");
        return makeSnapshot({
          summary: {
            ...makeSnapshot().summary,
            behindCount: 0,
          },
        });
      },
    };

    const store = createWorkspaceGitStore(
      transport,
      16,
      createWorkspaceWriteLeaseStore(),
    );
    await store.getState().bindExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: "ws-1",
      executionRootKey: "ws-1",
    });

    expect(await store.getState().discardFiles(["src/a.ts"])).toBe(true);
    expect(await store.getState().stashPush({ includeUntracked: true })).toBe(
      true,
    );
    expect(await store.getState().stashPop()).toBe(true);
    expect(await store.getState().fetchRemote()).toBe(true);
    expect(store.getState().status?.summary.behindCount).toBe(2);
    expect(await store.getState().pullRemote()).toBe(true);
    expect(store.getState().status?.summary.behindCount).toBe(0);
    expect(calls).toEqual([
      "discard:src/a.ts",
      "stash-push:true",
      "stash-pop",
      "fetch",
      "pull",
    ]);
  });

  test("blocks discard/fetch/pull/stash mutations when write lease is busy", async () => {
    const writeLease = createWorkspaceWriteLeaseStore();
    writeLease.getState().syncFromSnapshot(true);

    const store = createWorkspaceGitStore(
      {
        getGitStatus: async () => makeSnapshot(),
        getGitDiff: async () => {
          throw new Error("unused");
        },
        stageGitFiles: async () => makeSnapshot(),
        unstageGitFiles: async () => makeSnapshot(),
        discardGitFiles: async () => {
          throw new Error("must not run while write lease is busy");
        },
      },
      16,
      writeLease,
    );
    await store.getState().bindExecutionRoot({
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: "ws-1",
      executionRootKey: "ws-1",
    });
    writeLease.getState().syncFromSnapshot(true);

    expect(await store.getState().discardFiles(["README.md"])).toBe(false);
    expect(store.getState().mutationError).not.toBeNull();
  });
});
