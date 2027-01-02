/**
 * Unit tests for the shared workspace Git Zustand store (`workspaceGitStore`).
 * Covers source switching, lazy diff loading with stale-generation cancellation,
 * bounded LRU diff caching & `onGitChanged` invalidation, file/batch stage & unstage,
 * and non-Git / git-unavailable states.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  GitChangeEntry,
  GitDiffResult,
  GitDiffScope,
  GitStatusSnapshot,
} from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { createWorkspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import { createExecutionRootTarget } from "@/lib/executionRoot";

// Creates a main execution-root target fixture for Git store tests.
function mainRoot(workspaceId: string) {
  return createExecutionRootTarget({
    workspaceId,
    workspacePath: `/repo/${workspaceId}`,
  });
}

// Creates a minimal GitChangeEntry fixture for store tests.
function makeEntry(
  overrides: Partial<GitChangeEntry> & Pick<GitChangeEntry, "path" | "kind">,
): GitChangeEntry {
  return {
    workspaceRelativePath: overrides.path,
    originalPath: null,
    additions: 3,
    deletions: 1,
    isBinary: false,
    staged: false,
    conflicted: overrides.kind === "conflicted",
    untracked: overrides.kind === "untracked",
    ...overrides,
  };
}

// Creates a minimal GitDiffResult fixture for store tests.
function makeDiff(
  path: string,
  scope: GitDiffScope,
  patchBody = "@@ -1 +1 @@\n-old\n+new\n",
): GitDiffResult {
  return {
    path,
    scope,
    patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${patchBody}`,
    oldContent: "old\n",
    newContent: "new\n",
    isBinary: false,
    truncated: false,
    byteLength: 100,
    limitBytes: 8 * 1024 * 1024,
  };
}

// Builds a GitStatusSnapshot fixture from summary/entry overrides for scoped git transport stubs.
function buildGitSnapshot(
  workspaceId: string,
  options?: {
    summary?: Partial<GitStatusSnapshot["summary"]>;
    unstaged?: GitChangeEntry[];
    staged?: GitChangeEntry[];
  },
): GitStatusSnapshot {
  const unstaged = options?.unstaged ?? [];
  const staged = options?.staged ?? [];
  return {
    workspaceId,
    worktreePath: null,
    executionRootKey: "",
    summary: {
      available: true,
      reason: null,
      repoRoot: "/repo",
      workspacePrefix: null,
      currentBranch: "main",
      detachedHead: false,
      headOid: "abc",
      upstreamBranch: null,
      aheadCount: 0,
      behindCount: 0,
      defaultBranch: "main",
      remotes: [],
      dirty: unstaged.length > 0 || staged.length > 0,
      unstagedCount: unstaged.length,
      stagedCount: staged.length,
      conflictedCount: unstaged.filter((e) => e.conflicted).length,
      totalAdditions: [...unstaged, ...staged].reduce(
        (sum, e) => sum + e.additions,
        0,
      ),
      totalDeletions: [...unstaged, ...staged].reduce(
        (sum, e) => sum + e.deletions,
        0,
      ),
      userName: "Tester",
      userEmail: "tester@pamu.local",
      operationInProgress: null,
      preparedCommitMessage: null,
      headCommitMessage: null,
      ...options?.summary,
    },
    unstaged,
    staged,
  };
}

afterEach(() => {
  resetTestTransports();
});

describe("workspaceGitStore", () => {
  test("binds workspace, switches between unstaged and staged sources, and performs per-file & batch stage/unstage", async () => {
    let unstaged: GitChangeEntry[] = [
      makeEntry({ path: "src/a.ts", kind: "modified" }),
      makeEntry({ path: "src/new.ts", kind: "untracked", untracked: true }),
    ];
    let staged: GitChangeEntry[] = [
      makeEntry({ path: "src/staged.ts", kind: "added", staged: true }),
    ];
    const diffs: Record<string, GitDiffResult> = {
      "unstaged:src/a.ts": makeDiff("src/a.ts", "unstaged"),
      "unstaged:src/new.ts": makeDiff("src/new.ts", "unstaged"),
      "staged:src/staged.ts": makeDiff("src/staged.ts", "staged"),
    };

    installTestTransports({
      agent: {
        getGitStatus: async (workspaceId) =>
          buildGitSnapshot(workspaceId, { unstaged, staged }),
        getGitDiff: async ({ path, scope }) =>
          diffs[`${scope}:${path}`] ?? makeDiff(path, scope),
        stageGitFiles: async ({ workspaceId, paths }) => {
          const target =
            paths.length === 0 ? unstaged.map((e) => e.path) : paths;
          const moving = unstaged.filter((e) => target.includes(e.path));
          unstaged = unstaged.filter((e) => !target.includes(e.path));
          staged = [
            ...staged,
            ...moving.map((e) => ({ ...e, staged: true, untracked: false })),
          ];
          return buildGitSnapshot(workspaceId, { unstaged, staged });
        },
        unstageGitFiles: async ({ workspaceId, paths }) => {
          const target = paths.length === 0 ? staged.map((e) => e.path) : paths;
          const moving = staged.filter((e) => target.includes(e.path));
          staged = staged.filter((e) => !target.includes(e.path));
          unstaged = [
            ...unstaged,
            ...moving.map((e) => ({ ...e, staged: false })),
          ];
          return buildGitSnapshot(workspaceId, { unstaged, staged });
        },
      },
    });

    const store = createWorkspaceGitStore();
    await store.getState().bindExecutionRoot(mainRoot("ws-1"));

    expect(store.getState().status?.unstaged.length).toBe(2);
    expect(store.getState().status?.staged.length).toBe(1);
    expect(store.getState().activeSource).toBe("unstaged");
    expect(store.getState().selectedPath).toBe("src/a.ts");
    expect(store.getState().activeDiff?.path).toBe("src/a.ts");

    // Stage single file src/a.ts -> moves from unstaged to staged and selects remaining unstaged file.
    const stagedSingle = await store.getState().stageFiles(["src/a.ts"]);
    expect(stagedSingle).toBe(true);
    expect(store.getState().status?.unstaged.map((e) => e.path)).toEqual([
      "src/new.ts",
    ]);
    expect(store.getState().status?.staged.map((e) => e.path)).toEqual([
      "src/staged.ts",
      "src/a.ts",
    ]);
    expect(store.getState().selectedPath).toBe("src/new.ts");

    // Batch stage all remaining unstaged files.
    const stagedAll = await store.getState().stageAll();
    expect(stagedAll).toBe(true);
    expect(store.getState().status?.unstaged.length).toBe(0);
    expect(store.getState().status?.staged.length).toBe(3);

    // Switch to staged view -> automatically selects first staged file and loads its diff.
    await store.getState().setActiveSource("staged");
    expect(store.getState().activeSource).toBe("staged");
    expect(store.getState().selectedPath).toBe("src/staged.ts");
    expect(store.getState().activeDiff?.scope).toBe("staged");

    // Unstage one file then unstage all remaining staged files.
    await store.getState().unstageFiles(["src/staged.ts"]);
    expect(store.getState().status?.staged.length).toBe(2);
    await store.getState().unstageAll();
    expect(store.getState().status?.staged.length).toBe(0);
    expect(store.getState().status?.unstaged.length).toBe(3);
  });

  test("cancels stale in-flight diff responses via generation token and invalidates cache on onGitChanged", async () => {
    const slowDiff: { resolve: ((result: GitDiffResult) => void) | null } = {
      resolve: null,
    };
    let diffFetchCount = 0;
    let currentPatchVersion = "v1";

    const snapshot: GitStatusSnapshot = {
      workspaceId: "ws-1",
      worktreePath: null,
      executionRootKey: "",
      summary: {
        available: true,
        reason: null,
        repoRoot: "/repo",
        workspacePrefix: null,
        currentBranch: "main",
        detachedHead: false,
        headOid: "abc",
        upstreamBranch: null,
        aheadCount: 0,
        behindCount: 0,
        defaultBranch: "main",
        remotes: [],
        dirty: true,
        unstagedCount: 2,
        stagedCount: 0,
        conflictedCount: 0,
        totalAdditions: 2,
        totalDeletions: 2,
        userName: "Tester",
        userEmail: "tester@pamu.local",
        operationInProgress: null,
        preparedCommitMessage: null,
        headCommitMessage: null,
      },
      unstaged: [
        makeEntry({ path: "src/slow.ts", kind: "modified" }),
        makeEntry({ path: "src/fast.ts", kind: "modified" }),
      ],
      staged: [],
    };

    installTestTransports({
      agent: {
        getGitStatus: async () => snapshot,
        getGitDiff: async ({ path, scope }) => {
          diffFetchCount += 1;
          if (path === "src/slow.ts" && !slowDiff.resolve) {
            return new Promise<GitDiffResult>((resolve) => {
              slowDiff.resolve = resolve;
            });
          }
          return makeDiff(
            path,
            scope,
            `@@ -1 +1 @@\n-old\n+${currentPatchVersion}-${path}\n`,
          );
        },
        stageGitFiles: async () => snapshot,
        unstageGitFiles: async () => snapshot,
      },
    });

    const store = createWorkspaceGitStore();
    // Start binding (triggers slow diff load for src/slow.ts) without awaiting slow diff completion.
    const bindPromise = store.getState().bindExecutionRoot(mainRoot("ws-1"));
    await Promise.resolve();
    await Promise.resolve();

    // Rapidly switch selection to src/fast.ts while src/slow.ts is still in flight.
    await store.getState().selectChange("src/fast.ts", "unstaged");
    expect(store.getState().selectedPath).toBe("src/fast.ts");
    expect(store.getState().activeDiff?.path).toBe("src/fast.ts");

    // Resolve the stale slow diff late -> MUST be ignored!
    slowDiff.resolve?.(
      makeDiff("src/slow.ts", "unstaged", "@@ -1 +1 @@\n-old\n+stale\n"),
    );
    await bindPromise;
    expect(store.getState().selectedPath).toBe("src/fast.ts");
    expect(store.getState().activeDiff?.path).toBe("src/fast.ts");

    // Re-selecting src/fast.ts in same revision hits cache (no extra fetch).
    const countBeforeCacheHit = diffFetchCount;
    await store.getState().selectChange("src/fast.ts", "unstaged");
    expect(diffFetchCount).toBe(countBeforeCacheHit);

    // External git change event bumps revision, invalidates diff cache, and reloads active diff.
    currentPatchVersion = "v2";
    const revisionBefore = store.getState().revision;
    await store.getState().handleGitChangedEvent({
      workspaceId: "ws-1",
      worktreePath: null,
      executionRootKey: "",
      repoRoot: "/repo",
      currentBranch: "main",
      detachedHead: false,
      revision: 99,
    });
    expect(store.getState().revision).toBeGreaterThan(revisionBefore);
    expect(store.getState().activeDiff?.patch).toContain("v2-src/fast.ts");
  });

  test("enforces bounded LRU diff cache capacity", async () => {
    const entries = Array.from({ length: 6 }, (_, index) =>
      makeEntry({ path: `src/file-${index}.ts`, kind: "modified" }),
    );
    const snapshot: GitStatusSnapshot = {
      workspaceId: "ws-lru",
      worktreePath: null,
      executionRootKey: "",
      summary: {
        available: true,
        reason: null,
        repoRoot: "/repo",
        workspacePrefix: null,
        currentBranch: "main",
        detachedHead: false,
        headOid: "abc",
        upstreamBranch: null,
        aheadCount: 0,
        behindCount: 0,
        defaultBranch: "main",
        remotes: [],
        dirty: true,
        unstagedCount: entries.length,
        stagedCount: 0,
        conflictedCount: 0,
        totalAdditions: 6,
        totalDeletions: 0,
        userName: null,
        userEmail: null,
        operationInProgress: null,
        preparedCommitMessage: null,
        headCommitMessage: null,
      },
      unstaged: entries,
      staged: [],
    };

    installTestTransports({
      agent: {
        getGitStatus: async () => snapshot,
        getGitDiff: async ({ path, scope }) => makeDiff(path, scope),
        stageGitFiles: async () => snapshot,
        unstageGitFiles: async () => snapshot,
      },
    });

    const store = createWorkspaceGitStore(3);
    await store.getState().bindExecutionRoot(mainRoot("ws-lru"));
    for (const entry of entries) {
      await store.getState().selectChange(entry.path, "unstaged");
    }
    expect(store.getState().diffCacheOrder.length).toBe(3);
    expect(Object.keys(store.getState().diffCache).length).toBe(3);
  });

  test("handles non-Git repository and git_unavailable statuses cleanly without diff fetches", async () => {
    installTestTransports({
      agent: {
        getGitStatus: async (workspaceId) =>
          buildGitSnapshot(workspaceId, {
            summary: {
              available: false,
              reason:
                workspaceId === "ws-no-git"
                  ? "git_unavailable"
                  : "not_repository",
              repoRoot: null,
              currentBranch: null,
            },
          }),
      },
    });
    const store = createWorkspaceGitStore();
    await store.getState().bindExecutionRoot(mainRoot("ws-plain"));
    expect(store.getState().status?.summary.available).toBe(false);
    expect(store.getState().status?.summary.reason).toBe("not_repository");
    expect(store.getState().selectedPath).toBeNull();
    expect(store.getState().activeDiff).toBeNull();

    await store.getState().bindExecutionRoot(mainRoot("ws-no-git"));
    expect(store.getState().status?.summary.reason).toBe("git_unavailable");
  });

  test("selects staged changes cleanly without coupling to shell side-pane state", async () => {
    const navSnapshot = buildGitSnapshot("ws-nav", {
      unstaged: [makeEntry({ path: "src/feature.ts", kind: "modified" })],
      staged: [
        makeEntry({ path: "src/staged.ts", kind: "added", staged: true }),
      ],
    });
    installTestTransports({
      agent: {
        getGitStatus: async () => navSnapshot,
        getGitDiff: async ({ path, scope }) => makeDiff(path, scope),
      },
    });
    const store = createWorkspaceGitStore();
    await store.getState().bindExecutionRoot(mainRoot("ws-nav"));

    await store.getState().selectChange("src/staged.ts", "staged");
    expect(store.getState().activeSource).toBe("staged");
    expect(store.getState().selectedPath).toBe("src/staged.ts");
    expect(store.getState().activeDiff?.scope).toBe("staged");
  });

  test("drops concurrent status mutations while mutating is already true", async () => {
    let stageCalls = 0;
    let resolveStage!: (snap: GitStatusSnapshot) => void;
    const baseSnapshot = buildGitSnapshot("ws-lock", {
      unstaged: [makeEntry({ path: "src/a.ts", kind: "modified" })],
    });
    installTestTransports({
      agent: {
        getGitStatus: async () => baseSnapshot,
        getGitDiff: async ({ path, scope }) => makeDiff(path, scope),
        stageGitFiles: () => {
          stageCalls += 1;
          return new Promise<GitStatusSnapshot>((resolve) => {
            resolveStage = resolve;
          });
        },
      },
    });
    const store = createWorkspaceGitStore();
    await store.getState().bindExecutionRoot(mainRoot("ws-lock"));

    const first = store.getState().stageFiles(["src/a.ts"]);
    const second = store.getState().stageFiles(["src/a.ts"]);
    expect(await second).toBe(false);
    expect(stageCalls).toBe(1);

    resolveStage(
      buildGitSnapshot("ws-lock", {
        staged: [
          makeEntry({ path: "src/a.ts", kind: "modified", staged: true }),
        ],
      }),
    );
    expect(await first).toBe(true);
    expect(stageCalls).toBe(1);
  });

  test("runs fetch/pull independently of mutating, supports cancelRemoteSync, and commits fresh snapshot on diverged/conflict", async () => {
    let resolveFetch!: (value: {
      ok: boolean;
      status: "ok" | "cancelled" | "diverged" | "conflict";
      operationId: string;
      failureKind: null;
      message: string | null;
      outputExcerpt: null;
      outputTruncated: false;
      summary: GitStatusSnapshot["summary"];
      snapshot: GitStatusSnapshot;
    }) => void;
    const cancelledIds: string[] = [];
    const base = buildGitSnapshot("ws-sync", {
      unstaged: [makeEntry({ path: "src/a.ts", kind: "modified" })],
    });
    const stagedSnap = buildGitSnapshot("ws-sync", {
      staged: [makeEntry({ path: "src/a.ts", kind: "modified", staged: true })],
    });
    installTestTransports({
      agent: {
        getGitStatus: async () => base,
        getGitDiff: async ({ path, scope }) => makeDiff(path, scope),
        stageGitFiles: async () => stagedSnap,
        fetchGitRemote: () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          }),
        cancelGitRemoteSync: async (opId) => {
          cancelledIds.push(opId);
          return true;
        },
        pullGitRemote: async (req) => ({
          ok: false,
          status: "diverged",
          operationId: req.operationId ?? "pull-1",
          failureKind: null,
          message: "diverged",
          outputExcerpt: null,
          outputTruncated: false,
          summary: { ...base.summary, behindCount: 3 },
          snapshot: {
            ...base,
            summary: { ...base.summary, behindCount: 3 },
          },
        }),
      },
    });

    const store = createWorkspaceGitStore();
    await store.getState().bindExecutionRoot(mainRoot("ws-sync"));

    const fetchPromise = store.getState().fetchRemote();
    expect(store.getState().remoteSyncing).toBe("fetch");
    // Local staging must remain unblocked while fetch is pending.
    expect(await store.getState().stageFiles(["src/a.ts"])).toBe(true);
    expect(await store.getState().cancelRemoteSync()).toBe(true);
    expect(cancelledIds).toHaveLength(1);

    resolveFetch({
      ok: false,
      status: "cancelled",
      operationId: cancelledIds[0] ?? "",
      failureKind: null,
      message: null,
      outputExcerpt: null,
      outputTruncated: false,
      summary: stagedSnap.summary,
      snapshot: stagedSnap,
    });
    expect((await fetchPromise)?.status).toBe("cancelled");
    expect(store.getState().remoteSyncing).toBeNull();
    expect(store.getState().mutationError).toBeNull();

    const pullResult = await store.getState().pullRemote();
    expect(pullResult?.status).toBe("diverged");
    expect(store.getState().status?.summary.behindCount).toBe(3);
    expect(store.getState().remoteSyncDiverged).toBe(true);
    expect(store.getState().mutationError).not.toBeNull();
  });

  test("passes explicit merge/rebase pull strategies after divergence and switches to unstaged on conflict", async () => {
    const base = buildGitSnapshot("ws-div", {
      summary: { remotes: ["origin"], upstreamBranch: "origin/main" },
    });
    const receivedStrategies: Array<string | undefined> = [];
    const conflictSnap = buildGitSnapshot("ws-div", {
      summary: {
        remotes: ["origin"],
        upstreamBranch: "origin/main",
        operationInProgress: "merge",
      },
      unstaged: [makeEntry({ path: "src/conflict.ts", kind: "conflicted" })],
    });

    installTestTransports({
      agent: {
        getGitStatus: async () => base,
        getGitDiff: async ({ path, scope }) => makeDiff(path, scope),
        pullGitRemote: async (req) => {
          receivedStrategies.push(req.strategy);
          if (!req.strategy || req.strategy === "ff_only") {
            return {
              ok: false,
              status: "diverged",
              operationId: req.operationId ?? "op-div",
              failureKind: null,
              message: "Not possible to fast-forward",
              outputExcerpt: null,
              outputTruncated: false,
              summary: base.summary,
              snapshot: base,
            };
          }
          if (req.strategy === "merge") {
            return {
              ok: false,
              status: "conflict",
              operationId: req.operationId ?? "op-conflict",
              failureKind: null,
              message: "Automatic merge failed",
              outputExcerpt: null,
              outputTruncated: false,
              summary: conflictSnap.summary,
              snapshot: conflictSnap,
            };
          }
          return {
            ok: true,
            status: "ok",
            operationId: req.operationId ?? "op-rebase",
            failureKind: null,
            message: null,
            outputExcerpt: null,
            outputTruncated: false,
            summary: base.summary,
            snapshot: base,
          };
        },
      },
    });

    const store = createWorkspaceGitStore();
    await store.getState().bindExecutionRoot(mainRoot("ws-div"));
    await store.getState().setActiveSource("staged");

    const diverged = await store.getState().pullRemote();
    expect(diverged?.status).toBe("diverged");
    expect(store.getState().remoteSyncDiverged).toBe(true);

    // Selecting merge forwards strategy="merge", clears diverged flag, and reveals unstaged conflicts.
    const conflicted = await store.getState().pullRemote("merge");
    expect(conflicted?.status).toBe("conflict");
    expect(store.getState().remoteSyncDiverged).toBe(false);
    expect(store.getState().activeSource).toBe("unstaged");
    expect(store.getState().status?.summary.conflictedCount).toBe(1);

    // Selecting rebase forwards strategy="rebase" and clears error state on success.
    const rebased = await store.getState().pullRemote("rebase");
    expect(rebased?.status).toBe("ok");
    expect(store.getState().remoteSyncDiverged).toBe(false);
    expect(store.getState().mutationError).toBeNull();
    expect(receivedStrategies).toEqual([undefined, "merge", "rebase"]);
  });
});
