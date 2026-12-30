/**
 * Unit tests for inline diff comment pure helpers: range normalization, hunk line catalog &
 * excerpt extraction, refresh anchor reconciliation, and `pamu-quote` serialization round-trip.
 */
import { describe, expect, test } from "bun:test";
import { MAX_SELECTION_QUOTE_CHARS } from "@pamu/contracts";
import { parsePatchFiles } from "@pierre/diffs";
import {
  buildDiffReviewSubmissionPayload,
  type DiffLineComment,
  diffCommentToSelectionQuote,
  extractDiffCodeExcerpt,
  extractDiffLineCatalog,
  formatDiffLineRangeLabel,
  normalizeDiffLineRange,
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
});
