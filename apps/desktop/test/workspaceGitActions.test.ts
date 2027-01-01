/**
 * Unit tests for high-frequency local Git actions (discard, stash push/pop,
 * fetch, and fast-forward pull) on `createWorkspaceGitStore`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { GitStatusSnapshot } from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { createWorkspaceGitStore } from "@/features/workspace/git/workspaceGitStore";

afterEach(() => {
  resetTestTransports();
});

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
      preparedCommitMessage: null,
      headCommitMessage: null,
    },
    unstaged: [],
    staged: [],
    ...overrides,
  };
}

describe("local Git discard/stash/fetch/pull store actions", () => {
  test("executes discard, stash push/pop, fetch, and pull and updates store snapshot", async () => {
    const calls: string[] = [];
    installTestTransports({
      agent: {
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
          const snapshot = makeSnapshot({
            summary: {
              ...makeSnapshot().summary,
              behindCount: 2,
            },
          });
          return {
            ok: true,
            status: "ok",
            operationId: "op-fetch",
            failureKind: null,
            message: null,
            outputExcerpt: null,
            outputTruncated: false,
            summary: snapshot.summary,
            snapshot,
          };
        },
        pullGitRemote: async () => {
          calls.push("pull");
          const snapshot = makeSnapshot({
            summary: {
              ...makeSnapshot().summary,
              behindCount: 0,
            },
          });
          return {
            ok: true,
            status: "ok",
            operationId: "op-pull",
            failureKind: null,
            message: null,
            outputExcerpt: null,
            outputTruncated: false,
            summary: snapshot.summary,
            snapshot,
          };
        },
      },
    });

    const store = createWorkspaceGitStore(16);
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
    expect((await store.getState().fetchRemote())?.status).toBe("ok");
    expect(store.getState().status?.summary.behindCount).toBe(2);
    expect((await store.getState().pullRemote())?.status).toBe("ok");
    expect(store.getState().status?.summary.behindCount).toBe(0);
    expect(calls).toEqual([
      "discard:src/a.ts",
      "stash-push:true",
      "stash-pop",
      "fetch",
      "pull",
    ]);
  });
});
