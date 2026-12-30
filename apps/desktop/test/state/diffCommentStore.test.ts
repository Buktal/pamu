/**
 * Unit tests for `useDiffCommentStore`: multi-file persistence, edit/delete lifecycle,
 * per-root count and total-character bounds, 64-root LRU eviction, and refresh reconciliation.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  MAX_DIFF_COMMENT_BODY_CHARS,
  MAX_DIFF_COMMENT_ROOTS,
  MAX_DIFF_COMMENTS_PER_ROOT,
} from "@/lib/diff-comments";
import {
  countDiffCommentsByFile,
  filterDiffCommentsForFile,
  selectRootDiffComments,
  useDiffCommentStore,
} from "@/state";

describe("diffCommentStore", () => {
  beforeEach(() => {
    useDiffCommentStore.getState().reset();
  });

  test("stores, updates, deletes, and persists comments across files under one execution root", () => {
    const store = useDiffCommentStore.getState();
    const first = store.addComment("root-1", {
      filePath: "src/a.ts",
      side: "additions",
      startLine: 5,
      endLine: 7,
      codeExcerpt: "const a = 1;",
      body: "Rename variable",
    });
    const second = store.addComment("root-1", {
      filePath: "src/b.ts",
      side: "deletions",
      startLine: 2,
      endLine: 2,
      codeExcerpt: "oldCall();",
      body: "Confirm removal is safe",
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    const all = selectRootDiffComments(
      useDiffCommentStore.getState(),
      "root-1",
    );
    expect(all).toHaveLength(2);
    expect(filterDiffCommentsForFile(all, "src/a.ts")).toHaveLength(1);
    expect(countDiffCommentsByFile(all)).toEqual({
      "src/a.ts": 1,
      "src/b.ts": 1,
    });

    const updated = useDiffCommentStore
      .getState()
      .updateComment("root-1", first.comment.id, "Rename to descriptive name");
    expect(updated.ok).toBe(true);
    expect(
      selectRootDiffComments(useDiffCommentStore.getState(), "root-1")[0]?.body,
    ).toBe("Rename to descriptive name");

    useDiffCommentStore.getState().deleteComment("root-1", second.comment.id);
    expect(
      selectRootDiffComments(useDiffCommentStore.getState(), "root-1"),
    ).toHaveLength(1);

    useDiffCommentStore.getState().clearRootComments("root-1");
    expect(
      selectRootDiffComments(useDiffCommentStore.getState(), "root-1"),
    ).toHaveLength(0);
  });

  test("enforces empty, single-comment length, per-root count, and total char bounds", () => {
    const store = useDiffCommentStore.getState();

    expect(
      store.addComment("root-1", {
        filePath: "src/a.ts",
        side: "additions",
        startLine: 1,
        endLine: 1,
        codeExcerpt: "line",
        body: "   ",
      }),
    ).toEqual({ ok: false, reason: "empty" });

    expect(
      store.addComment("root-1", {
        filePath: "src/a.ts",
        side: "additions",
        startLine: 1,
        endLine: 1,
        codeExcerpt: "line",
        body: "x".repeat(MAX_DIFF_COMMENT_BODY_CHARS + 1),
      }),
    ).toEqual({ ok: false, reason: "single_limit" });

    for (let i = 0; i < MAX_DIFF_COMMENTS_PER_ROOT; i += 1) {
      const added = useDiffCommentStore.getState().addComment("root-1", {
        filePath: "src/a.ts",
        side: "additions",
        startLine: i + 1,
        endLine: i + 1,
        codeExcerpt: `line ${i}`,
        body: `Comment ${i}`,
      });
      expect(added.ok).toBe(true);
    }

    expect(
      useDiffCommentStore.getState().addComment("root-1", {
        filePath: "src/a.ts",
        side: "additions",
        startLine: 99,
        endLine: 99,
        codeExcerpt: "overflow",
        body: "One too many",
      }),
    ).toEqual({ ok: false, reason: "count_limit" });

    // Verify total payload character cap on a fresh root with large excerpts.
    for (let i = 0; i < 4; i += 1) {
      useDiffCommentStore.getState().addComment("root-large", {
        filePath: "src/big.ts",
        side: "additions",
        startLine: i + 1,
        endLine: i + 1,
        codeExcerpt: "a".repeat(3800),
        body: "b".repeat(1500),
      });
    }
    const overflowTotal = useDiffCommentStore
      .getState()
      .addComment("root-large", {
        filePath: "src/big.ts",
        side: "additions",
        startLine: 10,
        endLine: 10,
        codeExcerpt: "a".repeat(3800),
        body: "b".repeat(1500),
      });
    expect(overflowTotal).toEqual({ ok: false, reason: "total_limit" });
  });

  test("evicts oldest execution roots beyond MAX_DIFF_COMMENT_ROOTS and marks vanished anchors outdated", () => {
    for (let i = 0; i < MAX_DIFF_COMMENT_ROOTS + 5; i += 1) {
      useDiffCommentStore.getState().addComment(`root-${i}`, {
        filePath: "src/file.ts",
        side: "additions",
        startLine: 10,
        endLine: 10,
        codeExcerpt: "const x = 1;",
        body: `Note ${i}`,
      });
    }

    const state = useDiffCommentStore.getState();
    expect(state.rootOrder.length).toBe(MAX_DIFF_COMMENT_ROOTS);
    expect(state.commentsByRoot["root-0"]).toBeUndefined();
    expect(
      state.commentsByRoot[`root-${MAX_DIFF_COMMENT_ROOTS + 4}`],
    ).toBeDefined();

    const activeRoot = `root-${MAX_DIFF_COMMENT_ROOTS + 4}`;
    state.reconcileFileComments(activeRoot, "src/file.ts", {
      additions: new Set([1, 2, 3]),
      deletions: new Set(),
    });
    const reconciled = selectRootDiffComments(
      useDiffCommentStore.getState(),
      activeRoot,
    );
    expect(reconciled[0]?.outdated).toBe(true);
  });
});
