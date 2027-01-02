/**
 * Unit tests for inline diff comment pure helpers: range normalization, hunk line catalog &
 * excerpt extraction, refresh anchor reconciliation, and `pamu-quote` serialization round-trip.
 */
import { describe, expect, test } from "bun:test";
import { MAX_SELECTION_QUOTE_CHARS } from "@pamu/contracts";
import { parsePatchFiles } from "@pierre/diffs";
import {
  buildBranchDiffCommentScopeKey,
  buildCheckpointDiffCommentScopeKey,
  buildDiffReviewSubmissionPayload,
  buildLineRangeSelectionQuote,
  type DiffLineComment,
  diffCommentToSelectionQuote,
  extractDiffCodeExcerpt,
  extractDiffLineCatalog,
  extractFileCodeExcerpt,
  extractFileLineCatalog,
  formatDiffLineRangeLabel,
  matchesCheckpointCommentScope,
  matchesExecutionRootCommentScope,
  matchesThreadCheckpointCommentScope,
  matchesWorkspaceCommentScope,
  normalizeDiffLineRange,
  normalizeFileLineRange,
  reconcileDiffCommentsWithCatalog,
} from "@/lib/diff-comments";
import {
  parsePromptSelectionQuotes,
  serializePromptWithQuotes,
} from "@/lib/selection-quotes";

const SAMPLE_PATCH = [
  "diff --git a/src/example.ts b/src/example.ts",
  "index 1111111..2222222 100644",
  "--- a/src/example.ts",
  "+++ b/src/example.ts",
  "@@ -1,3 +1,4 @@",
  " const header = 1;",
  "-const legacy = oldValue();",
  "+const current = newValue();",
  "+const extra = compute(current);",
  " export { header };",
].join("\n");

function parseSampleDiff() {
  return parsePatchFiles(SAMPLE_PATCH).flatMap((entry) => entry.files);
}

describe("diffCommentModel", () => {
  test("normalizes single-line and reversed multi-line selections cleanly", () => {
    expect(
      normalizeDiffLineRange({ start: 12, end: 12, side: "additions" }),
    ).toEqual({
      side: "additions",
      startLine: 12,
      endLine: 12,
    });

    expect(
      normalizeDiffLineRange({ start: 18, end: 14, side: "deletions" }),
    ).toEqual({
      side: "deletions",
      startLine: 14,
      endLine: 18,
    });

    expect(normalizeDiffLineRange({ start: 0, end: -2 })).toEqual({
      side: "additions",
      startLine: 1,
      endLine: 1,
    });
  });

  test("formats compact range labels for additions and deletions", () => {
    expect(formatDiffLineRangeLabel("additions", 12, 12)).toBe("+L12");
    expect(formatDiffLineRangeLabel("additions", 12, 16)).toBe("+L12-L16");
    expect(formatDiffLineRangeLabel("deletions", 4, 4)).toBe("-L4");
    expect(formatDiffLineRangeLabel("deletions", 4, 7)).toBe("-L4-L7");
  });

  test("extracts line catalogs and bounded excerpts from parsed FileDiffMetadata", () => {
    const diffs = parseSampleDiff();
    const catalog = extractDiffLineCatalog(diffs);

    expect(catalog.deletions.has(2)).toBe(true);
    expect(catalog.additions.has(2)).toBe(true);
    expect(catalog.additions.has(3)).toBe(true);
    expect(catalog.additions.has(99)).toBe(false);

    const addedExcerpt = extractDiffCodeExcerpt(diffs, "additions", 2, 3);
    expect(addedExcerpt).toContain("const current = newValue();");
    expect(addedExcerpt).toContain("const extra = compute(current);");

    const removedExcerpt = extractDiffCodeExcerpt(diffs, "deletions", 2, 2);
    expect(removedExcerpt).toContain("const legacy = oldValue();");
  });

  test("reconciles anchors on diff refresh, marking vanished lines outdated without mutating other files", () => {
    const diffs = parseSampleDiff();
    const catalog = extractDiffLineCatalog(diffs);
    const comments: DiffLineComment[] = [
      {
        id: "c-valid",
        rootKey: "ws-1::root",
        filePath: "src/example.ts",
        side: "additions",
        startLine: 2,
        endLine: 3,
        codeExcerpt: "const current = newValue();",
        body: "Use const assertion here",
        outdated: false,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "c-vanished",
        rootKey: "ws-1::root",
        filePath: "src/example.ts",
        side: "additions",
        startLine: 40,
        endLine: 42,
        codeExcerpt: "removed()",
        body: "Check edge case",
        outdated: false,
        createdAt: 2,
        updatedAt: 2,
      },
      {
        id: "c-other-file",
        rootKey: "ws-1::root",
        filePath: "src/other.ts",
        side: "additions",
        startLine: 50,
        endLine: 50,
        codeExcerpt: "other()",
        body: "Keep intact",
        outdated: false,
        createdAt: 3,
        updatedAt: 3,
      },
    ];

    const reconciled = reconcileDiffCommentsWithCatalog(
      comments,
      "src/example.ts",
      catalog,
    );
    expect(reconciled.changed).toBe(true);
    expect(reconciled.comments[0]?.outdated).toBe(false);
    expect(reconciled.comments[1]?.outdated).toBe(true);
    expect(reconciled.comments[2]?.outdated).toBe(false);
  });

  test("serializes and parses diff review comments through pamu-quote with metadata intact", () => {
    const comment: DiffLineComment = {
      id: "c-1",
      rootKey: "ws-1::root",
      filePath: "apps/desktop/ui/App.tsx",
      side: "additions",
      startLine: 10,
      endLine: 12,
      codeExcerpt: "x".repeat(MAX_SELECTION_QUOTE_CHARS + 500),
      body: "Extract this into a helper",
      outdated: true,
      createdAt: 10,
      updatedAt: 10,
    };

    const quote = diffCommentToSelectionQuote(comment);
    expect(quote.sourceKind).toBe("diff");
    expect(quote.path).toBe("apps/desktop/ui/App.tsx");
    expect(quote.diffComment?.side).toBe("additions");
    expect(quote.diffComment?.startLine).toBe(10);
    expect(quote.diffComment?.endLine).toBe(12);
    expect(quote.diffComment?.outdated).toBe(true);
    expect(quote.diffComment?.comment).toBe("Extract this into a helper");
    expect(quote.text.length).toBeLessThanOrEqual(MAX_SELECTION_QUOTE_CHARS);

    const payload = buildDiffReviewSubmissionPayload(
      [comment],
      "Please address these comments:",
    );
    const serialized = serializePromptWithQuotes(
      payload.visiblePrompt,
      payload.quotes,
    );
    const parsed = parsePromptSelectionQuotes(serialized);
    expect(parsed.visiblePrompt).toBe("Please address these comments:");
    expect(parsed.quotes).toHaveLength(1);
    expect(parsed.quotes[0]?.sourceKind).toBe("diff");
    expect(parsed.quotes[0]?.path).toBe("apps/desktop/ui/App.tsx");
    expect(parsed.quotes[0]?.diffComment?.comment).toBe(
      "Extract this into a helper",
    );
    expect(parsed.quotes[0]?.diffComment?.outdated).toBe(true);
  });

  test("normalizes, formats, extracts, and serializes plain file inline comments", () => {
    expect(normalizeFileLineRange({ start: 9, end: 5 })).toEqual({
      side: "file",
      startLine: 5,
      endLine: 9,
    });
    expect(formatDiffLineRangeLabel("file", 5, 5)).toBe("L5");
    expect(formatDiffLineRangeLabel("file", 5, 9)).toBe("L5-L9");

    const fileContent = [
      "const first = 1;",
      "const second = 2;",
      "const third = 3;",
      "",
    ].join("\n");
    const fileCatalog = extractFileLineCatalog(fileContent);
    expect(fileCatalog.file?.has(1)).toBe(true);
    expect(fileCatalog.file?.has(3)).toBe(true);
    expect(fileCatalog.file?.has(4)).toBe(false);
    expect(extractFileCodeExcerpt(fileContent, 2, 3)).toBe(
      "const second = 2;\nconst third = 3;",
    );

    const fileComment: DiffLineComment = {
      id: "fc-1",
      rootKey: "ws-1::main",
      filePath: "src/app.ts",
      side: "file",
      startLine: 2,
      endLine: 3,
      codeExcerpt: "const second = 2;\nconst third = 3;",
      body: "Combine these declarations",
      outdated: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const quote = diffCommentToSelectionQuote(fileComment);
    expect(quote.sourceKind).toBe("file");
    expect(quote.path).toBe("src/app.ts");
    expect(quote.text).toContain("src/app.ts:L2-L3");
    expect(quote.diffComment).toEqual({
      side: "file",
      startLine: 2,
      endLine: 3,
      comment: "Combine these declarations",
    });

    const serialized = serializePromptWithQuotes("Review please", [quote]);
    const parsed = parsePromptSelectionQuotes(serialized);
    expect(parsed.quotes).toHaveLength(1);
    expect(parsed.quotes[0]?.sourceKind).toBe("file");
    expect(parsed.quotes[0]?.diffComment?.side).toBe("file");
  });

  test("builds bounded one-click line-range quotes without comment metadata for both plain files and diffs", () => {
    const fileQuote = buildLineRangeSelectionQuote({
      filePath: "./src/util.ts",
      side: "file",
      startLine: 4,
      endLine: 6,
      codeExcerpt: "function foo() {\n  return 42;\n}",
    });
    expect(fileQuote.sourceKind).toBe("file");
    expect(fileQuote.path).toBe("src/util.ts");
    expect(fileQuote.diffComment).toBeUndefined();
    expect(fileQuote.text).toContain("src/util.ts:L4-L6");
    expect(fileQuote.text).toContain("return 42;");

    const diffQuote = buildLineRangeSelectionQuote({
      filePath: "src/util.ts",
      side: "deletions",
      startLine: 10,
      endLine: 10,
      codeExcerpt: "x".repeat(MAX_SELECTION_QUOTE_CHARS + 200),
    });
    expect(diffQuote.sourceKind).toBe("diff");
    expect(diffQuote.diffComment).toBeUndefined();
    expect(diffQuote.text).toContain("src/util.ts:-L10");
    expect(diffQuote.text.length).toBeLessThanOrEqual(
      MAX_SELECTION_QUOTE_CHARS,
    );
  });

  test("relocates unique matches in place when lines are inserted or deleted above, and marks missing or ambiguous snippets outdated", () => {
    const originalComments: DiffLineComment[] = [
      {
        id: "c-unique-shift",
        rootKey: "ws-1::main",
        filePath: "src/service.ts",
        side: "file",
        startLine: 2,
        endLine: 3,
        codeExcerpt: "const uniqueAnchor = compute();\nreturn uniqueAnchor;",
        body: "Memoize result",
        outdated: false,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "c-ambiguous",
        rootKey: "ws-1::main",
        filePath: "src/service.ts",
        side: "file",
        startLine: 5,
        endLine: 5,
        codeExcerpt: "return null;",
        body: "Return typed error",
        outdated: false,
        createdAt: 2,
        updatedAt: 2,
      },
      {
        id: "c-deleted",
        rootKey: "ws-1::main",
        filePath: "src/service.ts",
        side: "file",
        startLine: 7,
        endLine: 7,
        codeExcerpt: "deprecatedCall();",
        body: "Remove soon",
        outdated: false,
        createdAt: 3,
        updatedAt: 3,
      },
      {
        id: "c-diff-sibling",
        rootKey: "ws-1::main",
        filePath: "src/service.ts",
        side: "additions",
        startLine: 99,
        endLine: 99,
        codeExcerpt: "addedInDiff();",
        body: "Diff comment stays untouched by file refresh",
        outdated: false,
        createdAt: 4,
        updatedAt: 4,
      },
    ];

    const refreshedContent = [
      "// new header 1",
      "// new header 2",
      "// new header 3",
      "const header = 1;",
      "const uniqueAnchor = compute();",
      "return uniqueAnchor;",
      "const middle = true;",
      "return null;",
      "const another = false;",
      "return null;",
    ].join("\n");

    const fileCatalog = extractFileLineCatalog(refreshedContent);
    const reconciled = reconcileDiffCommentsWithCatalog(
      originalComments,
      "src/service.ts",
      fileCatalog,
    );

    expect(reconciled.changed).toBe(true);
    // Unique snippet shifted from L2-L3 to L5-L6 in place.
    expect(reconciled.comments[0]).toMatchObject({
      id: "c-unique-shift",
      startLine: 5,
      endLine: 6,
      outdated: false,
    });
    // Ambiguous snippet ("return null;" appears at L8 and L10 while L5 changed) marked outdated conservatively.
    expect(reconciled.comments[1]).toMatchObject({
      id: "c-ambiguous",
      startLine: 5,
      endLine: 5,
      outdated: true,
    });
    // Deleted snippet marked outdated.
    expect(reconciled.comments[2]).toMatchObject({
      id: "c-deleted",
      startLine: 7,
      endLine: 7,
      outdated: true,
    });
    // Diff comment on the same file is untouched by a plain-file catalog reconciliation.
    expect(reconciled.comments[3]).toMatchObject({
      id: "c-diff-sibling",
      startLine: 99,
      endLine: 99,
      outdated: false,
    });
  });

  test("keeps an unmoved comment valid even when its snippet appears elsewhere, and relocates shifted diff hunks", () => {
    const duplicateContent = [
      "const a = 1;",
      "return null;",
      "const b = 2;",
      "return null;",
    ].join("\n");
    const commentOnLine2: DiffLineComment = {
      id: "c-in-place-dup",
      rootKey: "ws-1::main",
      filePath: "src/dup.ts",
      side: "file",
      startLine: 2,
      endLine: 2,
      codeExcerpt: "return null;",
      body: "Check early return",
      outdated: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const inPlace = reconcileDiffCommentsWithCatalog(
      [commentOnLine2],
      "src/dup.ts",
      extractFileLineCatalog(duplicateContent),
    );
    expect(inPlace.changed).toBe(false);
    expect(inPlace.comments[0]?.outdated).toBe(false);

    // Shifted diff hunk: previously at +L2-L3, now shifted to +L12-L13.
    const shiftedPatch = [
      "diff --git a/src/example.ts b/src/example.ts",
      "index 1111111..3333333 100644",
      "--- a/src/example.ts",
      "+++ b/src/example.ts",
      "@@ -11,3 +11,4 @@",
      " const header = 1;",
      "-const legacy = oldValue();",
      "+const current = newValue();",
      "+const extra = compute(current);",
      " export { header };",
    ].join("\n");
    const shiftedDiffs = parsePatchFiles(shiftedPatch).flatMap(
      (entry) => entry.files,
    );
    const diffComment: DiffLineComment = {
      id: "c-shifted-diff",
      rootKey: "ws-1::main",
      filePath: "src/example.ts",
      side: "additions",
      startLine: 2,
      endLine: 3,
      codeExcerpt:
        "const current = newValue();\nconst extra = compute(current);",
      body: "Nice extraction",
      outdated: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const relocatedDiff = reconcileDiffCommentsWithCatalog(
      [diffComment],
      "src/example.ts",
      extractDiffLineCatalog(shiftedDiffs),
    );
    expect(relocatedDiff.changed).toBe(true);
    expect(relocatedDiff.comments[0]).toMatchObject({
      startLine: 12,
      endLine: 13,
      outdated: false,
    });
  });

  test("matches workspace, execution-root, branch-diff, thread, and checkpoint comment scopes accurately", () => {
    const mainRoot = "ws-1::main";
    const wtRoot = "ws-1::wt::/tmp/wt-a";
    const mainBranch = buildBranchDiffCommentScopeKey(mainRoot);
    const wtBranch = buildBranchDiffCommentScopeKey(wtRoot);
    const cpMain = buildCheckpointDiffCommentScopeKey(mainRoot, "th-1", "t-1");
    const cpWt = buildCheckpointDiffCommentScopeKey(wtRoot, "th-2", "t-9");
    const otherWs = "ws-10::main";

    expect(mainBranch).toBe("ws-1::main::branch-diff");
    expect(wtBranch).toBe("ws-1::wt::/tmp/wt-a::branch-diff");

    expect(matchesWorkspaceCommentScope(mainRoot, "ws-1")).toBe(true);
    expect(matchesWorkspaceCommentScope(wtRoot, "ws-1")).toBe(true);
    expect(matchesWorkspaceCommentScope(mainBranch, "ws-1")).toBe(true);
    expect(matchesWorkspaceCommentScope(wtBranch, "ws-1")).toBe(true);
    expect(matchesWorkspaceCommentScope(cpMain, "ws-1")).toBe(true);
    expect(matchesWorkspaceCommentScope(cpWt, "ws-1")).toBe(true);
    expect(matchesWorkspaceCommentScope(otherWs, "ws-1")).toBe(false);

    expect(matchesExecutionRootCommentScope(wtRoot, wtRoot)).toBe(true);
    expect(matchesExecutionRootCommentScope(wtBranch, wtRoot)).toBe(true);
    expect(matchesExecutionRootCommentScope(cpWt, wtRoot)).toBe(true);
    expect(matchesExecutionRootCommentScope(mainRoot, wtRoot)).toBe(false);
    expect(matchesExecutionRootCommentScope(mainBranch, wtRoot)).toBe(false);
    expect(matchesExecutionRootCommentScope(cpMain, wtRoot)).toBe(false);

    expect(matchesThreadCheckpointCommentScope(cpMain, "th-1")).toBe(true);
    expect(matchesThreadCheckpointCommentScope(cpWt, "th-1")).toBe(false);
    expect(matchesThreadCheckpointCommentScope(mainRoot, "th-1")).toBe(false);

    expect(matchesCheckpointCommentScope(cpMain, "th-1", "t-1")).toBe(true);
    expect(matchesCheckpointCommentScope(cpMain, "th-1", "t-2")).toBe(false);
    expect(matchesCheckpointCommentScope(cpWt, "th-1", "t-1")).toBe(false);
  });
});
