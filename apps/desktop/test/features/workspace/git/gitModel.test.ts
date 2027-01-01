/**
 * Unit tests for pure Git workspace state projection, virtualized change grouping,
 * and `<CodeView>` diff routing (normal, context-expanded,
 * high-line plain-text, unparseable raw fallback, >8 MiB truncated, and binary).
 */
import { describe, expect, test } from "bun:test";
import type {
  GitChangeEntry,
  GitDiffResult,
  GitStatusSnapshot,
} from "@pamu/contracts";
import { classifyGitDiffView } from "@/features/workspace/git/gitDiffClassifier";
import {
  buildGitDiffCacheKey,
  buildStagedChangeRows,
  buildUnstagedChangeRows,
  getGitChangeBadgeMeta,
  projectGitStatusByPath,
  splitChangePath,
} from "@/features/workspace/git/gitModel";

// Creates a minimal GitChangeEntry fixture for unit tests.
function makeEntry(
  overrides: Partial<GitChangeEntry> & Pick<GitChangeEntry, "path" | "kind">,
): GitChangeEntry {
  return {
    workspaceRelativePath: overrides.path,
    originalPath: null,
    additions: 1,
    deletions: 0,
    isBinary: false,
    staged: false,
    conflicted: overrides.kind === "conflicted",
    untracked: overrides.kind === "untracked",
    ...overrides,
  };
}

// Creates a minimal GitStatusSnapshot fixture for unit tests.
function makeSnapshot(
  overrides?: Partial<GitStatusSnapshot>,
): GitStatusSnapshot {
  return {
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
      headOid: "abc1234",
      upstreamBranch: null,
      aheadCount: 0,
      behindCount: 0,
      defaultBranch: "main",
      remotes: [],
      dirty: true,
      unstagedCount: 0,
      stagedCount: 0,
      conflictedCount: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      userName: "Tester",
      userEmail: "tester@pamu.local",
      operationInProgress: null,
      preparedCommitMessage: null,
      headCommitMessage: null,
    },
    unstaged: [],
    staged: [],
    ...overrides,
  };
}

describe("gitModel", () => {
  test("groups unstaged changes into conflicted, modified, and untracked sections while omitting empty groups", () => {
    const entries: GitChangeEntry[] = [
      makeEntry({ path: "src/new.ts", kind: "untracked", untracked: true }),
      makeEntry({ path: "src/app.ts", kind: "modified" }),
      makeEntry({
        path: "src/conflict.ts",
        kind: "conflicted",
        conflicted: true,
      }),
      makeEntry({ path: "src/old.ts", kind: "deleted" }),
    ];

    const rows = buildUnstagedChangeRows(entries);
    expect(
      rows.map((row) =>
        row.kind === "section"
          ? `section:${row.section}:${row.count}`
          : `entry:${row.entry.path}:${row.scope}`,
      ),
    ).toEqual([
      "section:conflicted:1",
      "entry:src/conflict.ts:unstaged",
      "section:modified:2",
      "entry:src/app.ts:unstaged",
      "entry:src/old.ts:unstaged",
      "section:untracked:1",
      "entry:src/new.ts:unstaged",
    ]);

    const onlyModified = buildUnstagedChangeRows([
      makeEntry({ path: "README.md", kind: "modified" }),
    ]);
    expect(
      onlyModified.map((row) =>
        row.kind === "section" ? `section:${row.section}` : row.entry.path,
      ),
    ).toEqual(["section:modified", "README.md"]);

    expect(buildUnstagedChangeRows([])).toEqual([]);
  });

  test("builds flat staged virtual rows tagged with staged scope", () => {
    const staged: GitChangeEntry[] = [
      makeEntry({ path: "src/a.ts", kind: "added", staged: true }),
      makeEntry({ path: "src/b.ts", kind: "modified", staged: true }),
    ];

    const rows = buildStagedChangeRows(staged);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      kind: "entry",
      scope: "staged",
      entry: { path: "src/a.ts" },
    });
    expect(rows[1]).toMatchObject({
      kind: "entry",
      scope: "staged",
      entry: { path: "src/b.ts" },
    });
  });

  test("projects gitStatusByPath with precedence and respects workspacePrefix filtering", () => {
    const snapshot = makeSnapshot({
      summary: {
        ...makeSnapshot().summary,
        workspacePrefix: "apps/desktop",
      },
      staged: [
        makeEntry({
          path: "apps/desktop/src/both.ts",
          workspaceRelativePath: "src/both.ts",
          kind: "added",
          staged: true,
        }),
        makeEntry({
          path: "apps/desktop/src/renamed.ts",
          workspaceRelativePath: "src/renamed.ts",
          kind: "renamed",
          staged: true,
        }),
        makeEntry({
          path: "other-package/outside.ts",
          workspaceRelativePath: null,
          kind: "modified",
          staged: true,
        }),
      ],
      unstaged: [
        makeEntry({
          path: "apps/desktop/src/both.ts",
          workspaceRelativePath: "src/both.ts",
          kind: "modified",
        }),
        makeEntry({
          path: "apps/desktop/src/conflict.ts",
          workspaceRelativePath: "src/conflict.ts",
          kind: "conflicted",
          conflicted: true,
        }),
        makeEntry({
          path: "apps/desktop/src/untracked.ts",
          workspaceRelativePath: "src/untracked.ts",
          kind: "untracked",
          untracked: true,
        }),
      ],
    });

    const map = projectGitStatusByPath(snapshot);
    expect(map.get("src/both.ts")).toBe("modified");
    expect(map.get("src/renamed.ts")).toBe("modified");
    expect(map.get("src/conflict.ts")).toBe("conflicted");
    expect(map.get("src/untracked.ts")).toBe("untracked");
    expect(map.has("other-package/outside.ts")).toBe(false);
    expect(projectGitStatusByPath(null).size).toBe(0);
  });

  test("splits change paths and maps semantic Git badge letters and token classes", () => {
    expect(splitChangePath("apps/desktop/ui/App.tsx")).toEqual({
      fileName: "App.tsx",
      parentDir: "apps/desktop/ui",
    });
    expect(splitChangePath("Cargo.toml")).toEqual({
      fileName: "Cargo.toml",
      parentDir: null,
    });

    expect(getGitChangeBadgeMeta("modified")).toEqual({
      letter: "M",
      colorClass: "text-git-modified",
    });
    expect(getGitChangeBadgeMeta("added")).toEqual({
      letter: "A",
      colorClass: "text-git-added",
    });
    expect(getGitChangeBadgeMeta("deleted")).toEqual({
      letter: "D",
      colorClass: "text-git-deleted",
    });
    expect(getGitChangeBadgeMeta("renamed")).toEqual({
      letter: "R",
      colorClass: "text-git-modified",
    });
    expect(getGitChangeBadgeMeta("untracked")).toEqual({
      letter: "U",
      colorClass: "text-git-added",
    });
    expect(getGitChangeBadgeMeta("conflicted")).toEqual({
      letter: "!",
      colorClass: "text-git-deleted",
    });
  });

  test("routes binary, >8 MiB truncated, context-expanded, patch-only, high-line, and unparseable diffs cleanly", () => {
    // Binary diff
    const binary = classifyGitDiffView({
      path: "assets/logo.png",
      scope: "unstaged",
      patch: "",
      oldContent: null,
      newContent: null,
      isBinary: true,
      truncated: false,
      byteLength: 0,
      limitBytes: 8 * 1024 * 1024,
    });
    expect(binary).toEqual({
      kind: "binary",
      path: "assets/logo.png",
      scope: "unstaged",
    });

    // > 8 MiB truncated diff
    const truncated = classifyGitDiffView({
      path: "data/huge.sql",
      scope: "unstaged",
      patch: "diff --git a/data/huge.sql b/data/huge.sql\n+INSERT INTO...",
      oldContent: null,
      newContent: null,
      isBinary: false,
      truncated: true,
      byteLength: 9 * 1024 * 1024,
      limitBytes: 8 * 1024 * 1024,
    });
    expect(truncated.kind).toBe("truncated");
    if (truncated.kind === "truncated") {
      expect(truncated.byteLength).toBe(9 * 1024 * 1024);
      expect(truncated.previewText).toContain("INSERT INTO");
    }

    // Normal diff with oldContent & newContent -> context expansion enabled
    const withFullContents = classifyGitDiffView({
      path: "src/app.ts",
      scope: "unstaged",
      patch: [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -1,3 +1,3 @@",
        " const a = 1;",
        "-const b = 2;",
        "+const b = 3;",
        " export { a, b };",
      ].join("\n"),
      oldContent: "const a = 1;\nconst b = 2;\nexport { a, b };\n",
      newContent: "const a = 1;\nconst b = 3;\nexport { a, b };\n",
      isBinary: false,
      truncated: false,
      byteLength: 140,
      limitBytes: 8 * 1024 * 1024,
    });
    expect(withFullContents.kind).toBe("code_diff");
    if (withFullContents.kind === "code_diff") {
      expect(withFullContents.supportsContextExpansion).toBe(true);
      expect(withFullContents.highLineMode).toBe(false);
      expect(withFullContents.fileDiffs.length).toBe(1);
    }

    // High-line diff triggers plain-text degradation flag
    const highLine = classifyGitDiffView(
      {
        path: "src/big.ts",
        scope: "staged",
        patch: [
          "diff --git a/src/big.ts b/src/big.ts",
          "--- a/src/big.ts",
          "+++ b/src/big.ts",
          "@@ -1,2 +1,2 @@",
          "-old1",
          "-old2",
          "+new1",
          "+new2",
        ].join("\n"),
        oldContent: null,
        newContent: null,
        isBinary: false,
        truncated: false,
        byteLength: 120,
        limitBytes: 8 * 1024 * 1024,
      },
      2,
    );
    expect(highLine.kind).toBe("code_diff");
    if (highLine.kind === "code_diff") {
      expect(highLine.highLineMode).toBe(true);
      expect(highLine.supportsContextExpansion).toBe(false);
    }

    // Unparseable patch gracefully falls back to raw text without throwing
    const rawFallback = classifyGitDiffView({
      path: "notes.txt",
      scope: "unstaged",
      patch: "<<< malformed non-unified patch payload >>>",
      oldContent: null,
      newContent: null,
      isBinary: false,
      truncated: false,
      byteLength: 43,
      limitBytes: 8 * 1024 * 1024,
    });
    expect(rawFallback.kind).toBe("raw_fallback");
    if (rawFallback.kind === "raw_fallback") {
      expect(rawFallback.text).toContain("malformed non-unified");
    }

    // Empty diff
    const emptyDiff: GitDiffResult = {
      path: "empty.txt",
      scope: "unstaged",
      patch: "",
      oldContent: null,
      newContent: null,
      isBinary: false,
      truncated: false,
      byteLength: 0,
      limitBytes: 8 * 1024 * 1024,
    };
    expect(classifyGitDiffView(emptyDiff)).toEqual({
      kind: "empty",
      path: "empty.txt",
      scope: "unstaged",
    });
  });

  test("builds deterministic Git diff cache keys scoped by root, revision, scope, and path", () => {
    expect(
      buildGitDiffCacheKey({
        rootKey: "ws-1",
        revision: 1,
        scope: "unstaged",
        path: "a.ts",
      }),
    ).toBe("ws-1:1:unstaged:a.ts");
  });
});
