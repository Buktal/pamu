/**
 * Unit tests for `useDiffCommentStore`: multi-file persistence, edit/delete lifecycle,
 * per-root count and total-character bounds, 64-root LRU eviction, and refresh reconciliation.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  buildBranchDiffCommentScopeKey,
  buildCheckpointDiffCommentScopeKey,
  MAX_DIFF_COMMENT_BODY_CHARS,
  MAX_DIFF_COMMENT_ROOTS,
  MAX_DIFF_COMMENTS_PER_ROOT,
} from "@/lib/diff-comments";
import {
  countDiffCommentsByFile,
  DIFF_COMMENTS_STORAGE_KEY,
  filterDiffCommentsForFile,
  selectRootDiffComments,
  useDiffCommentStore,
} from "@/state";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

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

  test("persists comments to localStorage and rehydrates them cleanly with strict Zod and cap enforcement", async () => {
    const prevStorage = globalThis.localStorage;
    const storage = createMemoryStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
      writable: true,
    });

    try {
      useDiffCommentStore.getState().reset();
      const added = useDiffCommentStore.getState().addComment("ws-1::main", {
        filePath: "src/app.ts",
        side: "file",
        startLine: 12,
        endLine: 14,
        codeExcerpt: "const x = 1;\nconst y = 2;\nreturn x + y;",
        body: "Keep across restart",
      });
      expect(added.ok).toBe(true);

      const savedRaw = storage.getItem(DIFF_COMMENTS_STORAGE_KEY);
      expect(savedRaw).not.toBeNull();
      expect(savedRaw).toContain("Keep across restart");

      // Simulate restart: wipe in-memory state, restore persisted snapshot, and rehydrate.
      useDiffCommentStore.setState({ commentsByRoot: {}, rootOrder: [] });
      storage.setItem(DIFF_COMMENTS_STORAGE_KEY, savedRaw ?? "");
      await useDiffCommentStore.persist.rehydrate();
      const restored = selectRootDiffComments(
        useDiffCommentStore.getState(),
        "ws-1::main",
      );
      expect(restored).toHaveLength(1);
      expect(restored[0]).toMatchObject({
        filePath: "src/app.ts",
        side: "file",
        startLine: 12,
        endLine: 14,
        body: "Keep across restart",
      });

      // Corrupted persisted payload falls back safely without throwing.
      useDiffCommentStore.setState({ commentsByRoot: {}, rootOrder: [] });
      storage.setItem(
        DIFF_COMMENTS_STORAGE_KEY,
        JSON.stringify({
          state: { commentsByRoot: { bad: "not-an-array" } },
          version: 0,
        }),
      );
      await useDiffCommentStore.persist.rehydrate();
      expect(useDiffCommentStore.getState().commentsByRoot).toEqual({});

      // Oversized persisted payload is strictly clamped to per-root and root-count bounds.
      const overflowComments = Array.from(
        { length: MAX_DIFF_COMMENTS_PER_ROOT + 4 },
        (_, i) => ({
          id: `c-${i}`,
          rootKey: "ws-over::main",
          filePath: "src/file.ts",
          side: "file" as const,
          startLine: i + 1,
          endLine: i + 1,
          codeExcerpt: `line ${i}`,
          body: `Note ${i}`,
          outdated: false,
          createdAt: i,
          updatedAt: i,
        }),
      );
      useDiffCommentStore.setState({ commentsByRoot: {}, rootOrder: [] });
      storage.setItem(
        DIFF_COMMENTS_STORAGE_KEY,
        JSON.stringify({
          state: {
            commentsByRoot: { "ws-over::main": overflowComments },
            rootOrder: ["ws-over::main"],
          },
          version: 0,
        }),
      );
      await useDiffCommentStore.persist.rehydrate();
      expect(
        selectRootDiffComments(useDiffCommentStore.getState(), "ws-over::main"),
      ).toHaveLength(MAX_DIFF_COMMENTS_PER_ROOT);
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: prevStorage,
        configurable: true,
        writable: true,
      });
    }
  });

  test("clears workspace, worktree execution-root, thread checkpoint, and single checkpoint scopes without collateral deletion", () => {
    const store = useDiffCommentStore.getState();
    const ws1Main = "ws-1::main";
    const ws1MainBranch = buildBranchDiffCommentScopeKey(ws1Main);
    const ws1Wt = "ws-1::wt::/wt/a";
    const ws1WtBranch = buildBranchDiffCommentScopeKey(ws1Wt);
    const ws1Cp1 = buildCheckpointDiffCommentScopeKey(ws1Main, "th-1", "t-1");
    const ws1Cp2 = buildCheckpointDiffCommentScopeKey(ws1Main, "th-1", "t-2");
    const ws1WtCp = buildCheckpointDiffCommentScopeKey(ws1Wt, "th-2", "t-1");
    const ws2Main = "ws-2::main";

    for (const scope of [
      ws1Main,
      ws1MainBranch,
      ws1Wt,
      ws1WtBranch,
      ws1Cp1,
      ws1Cp2,
      ws1WtCp,
      ws2Main,
    ]) {
      store.addComment(scope, {
        filePath: "src/a.ts",
        side: "file",
        startLine: 1,
        endLine: 1,
        codeExcerpt: "x",
        body: `note-${scope}`,
      });
    }

    // 1. Prune single checkpoint (th-1, t-1) -> leaves (th-1, t-2) and everything else.
    useDiffCommentStore.getState().clearCheckpointComments("th-1", "t-1");
    expect(
      useDiffCommentStore.getState().commentsByRoot[ws1Cp1],
    ).toBeUndefined();
    expect(useDiffCommentStore.getState().commentsByRoot[ws1Cp2]).toHaveLength(
      1,
    );

    // 2. Hard delete thread th-1 -> clears remaining checkpoint (th-1, t-2), preserves main root and th-2.
    useDiffCommentStore.getState().clearThreadCheckpointComments("th-1");
    expect(
      useDiffCommentStore.getState().commentsByRoot[ws1Cp2],
    ).toBeUndefined();
    expect(useDiffCommentStore.getState().commentsByRoot[ws1Main]).toHaveLength(
      1,
    );
    expect(
      useDiffCommentStore.getState().commentsByRoot[ws1MainBranch],
    ).toHaveLength(1);
    expect(useDiffCommentStore.getState().commentsByRoot[ws1WtCp]).toHaveLength(
      1,
    );

    // 3. Remove managed worktree ws1Wt -> clears worktree root, its branch-diff scope, and its checkpoint.
    useDiffCommentStore.getState().clearExecutionRootComments(ws1Wt);
    expect(
      useDiffCommentStore.getState().commentsByRoot[ws1Wt],
    ).toBeUndefined();
    expect(
      useDiffCommentStore.getState().commentsByRoot[ws1WtBranch],
    ).toBeUndefined();
    expect(
      useDiffCommentStore.getState().commentsByRoot[ws1WtCp],
    ).toBeUndefined();
    expect(useDiffCommentStore.getState().commentsByRoot[ws1Main]).toHaveLength(
      1,
    );
    expect(
      useDiffCommentStore.getState().commentsByRoot[ws1MainBranch],
    ).toHaveLength(1);
    expect(useDiffCommentStore.getState().commentsByRoot[ws2Main]).toHaveLength(
      1,
    );

    // 4. Remove workspace ws-1 -> clears ws1Main + ws1MainBranch and preserves ws2Main.
    useDiffCommentStore.getState().clearWorkspaceComments("ws-1");
    expect(
      useDiffCommentStore.getState().commentsByRoot[ws1Main],
    ).toBeUndefined();
    expect(
      useDiffCommentStore.getState().commentsByRoot[ws1MainBranch],
    ).toBeUndefined();
    expect(useDiffCommentStore.getState().commentsByRoot[ws2Main]).toHaveLength(
      1,
    );
  });
});

afterEach(() => {
  useDiffCommentStore.getState().reset();
});
