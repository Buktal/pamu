/**
 * Unit tests for `diffLinePickerModel`: catalog extraction, range summaries, initial picker state,
 * and single-line / multi-line / hunk-gap validation against `extractDiffLineCatalog`.
 */
import { describe, expect, test } from "bun:test";
import { parsePatchForCodeView } from "@/components/code-view/codeViewModel";
import {
  buildDiffLinePickerCatalog,
  formatValidLineRangesSummary,
  resolveInitialLinePickerState,
  validateDiffLinePickerInput,
} from "@/lib/diff-comments";

const MULTI_HUNK_PATCH = [
  "diff --git a/src/demo.ts b/src/demo.ts",
  "index 1111111..2222222 100644",
  "--- a/src/demo.ts",
  "+++ b/src/demo.ts",
  "@@ -1,3 +1,4 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 20;",
  "+const c = 30;",
  " const d = 4;",
  "@@ -12,2 +13,3 @@",
  " function end() {",
  "+  return true;",
  " }",
  "",
].join("\n");

const ADDITIONS_ONLY_PATCH = [
  "diff --git a/src/new.ts b/src/new.ts",
  "new file mode 100644",
  "index 0000000..1111111",
  "--- /dev/null",
  "+++ b/src/new.ts",
  "@@ -0,0 +1,2 @@",
  "+export const x = 1;",
  "+export const y = 2;",
  "",
].join("\n");

function parseFiles(patch: string) {
  const parsed = parsePatchForCodeView(patch, "picker-model-test");
  expect(parsed.kind).toBe("files");
  return parsed.kind === "files" ? parsed.files : [];
}

describe("diffLinePickerModel", () => {
  test("extracts sorted additions/deletions catalogs and available sides", () => {
    const empty = buildDiffLinePickerCatalog(null);
    expect(empty.availableSides).toEqual([]);
    expect(empty.defaultSide).toBeNull();

    const both = buildDiffLinePickerCatalog(parseFiles(MULTI_HUNK_PATCH));
    expect(both.availableSides).toEqual(["additions", "deletions"]);
    expect(both.defaultSide).toBe("additions");
    expect(both.additions).toEqual([1, 2, 3, 4, 13, 14, 15]);
    expect(both.deletions).toEqual([1, 2, 3, 12, 13]);

    const addedOnly = buildDiffLinePickerCatalog(
      parseFiles(ADDITIONS_ONLY_PATCH),
    );
    expect(addedOnly.availableSides).toEqual(["additions"]);
    expect(addedOnly.additions).toEqual([1, 2]);
    expect(addedOnly.deletions).toEqual([]);
  });

  test("formats sorted line numbers into compact contiguous range summaries", () => {
    expect(formatValidLineRangesSummary([])).toBe("");
    expect(formatValidLineRangesSummary([5])).toBe("5");
    expect(formatValidLineRangesSummary([1, 2, 3, 4, 13, 14, 15])).toBe(
      "1–4, 13–15",
    );
    expect(formatValidLineRangesSummary([2, 4, 6, 7])).toBe("2, 4, 6–7");
  });

  test("resolves initial picker state from catalog and optional valid initialRange", () => {
    const catalog = buildDiffLinePickerCatalog(parseFiles(MULTI_HUNK_PATCH));
    expect(resolveInitialLinePickerState(catalog)).toEqual({
      side: "additions",
      startInput: "1",
      endInput: "1",
    });
    expect(
      resolveInitialLinePickerState(catalog, {
        side: "deletions",
        startLine: 2,
        endLine: 3,
      }),
    ).toEqual({
      side: "deletions",
      startInput: "2",
      endInput: "3",
    });
    expect(
      resolveInitialLinePickerState(catalog, {
        side: "additions",
        startLine: 99,
        endLine: 100,
      }),
    ).toEqual({
      side: "additions",
      startInput: "1",
      endInput: "1",
    });
  });

  test("validates single lines, multi-line ranges, invalid inputs, and hunk gaps", () => {
    const catalog = buildDiffLinePickerCatalog(parseFiles(MULTI_HUNK_PATCH));

    // Empty end line defaults to single-line selection.
    expect(
      validateDiffLinePickerInput({
        catalog,
        side: "additions",
        startInput: "2",
        endInput: "",
      }),
    ).toEqual({
      ok: true,
      range: { side: "additions", startLine: 2, endLine: 2 },
    });

    // Contiguous multi-line range on deletions.
    expect(
      validateDiffLinePickerInput({
        catalog,
        side: "deletions",
        startInput: "1",
        endInput: "3",
      }),
    ).toEqual({
      ok: true,
      range: { side: "deletions", startLine: 1, endLine: 3 },
    });

    // Non-positive or non-integer start line.
    expect(
      validateDiffLinePickerInput({
        catalog,
        side: "additions",
        startInput: "0",
        endInput: "2",
      }),
    ).toEqual({
      ok: false,
      field: "start",
      errorKey: "diffComments.pickerErrorInvalidLine",
    });

    // Start line absent from diff.
    expect(
      validateDiffLinePickerInput({
        catalog,
        side: "additions",
        startInput: "8",
        endInput: "8",
      }),
    ).toEqual({
      ok: false,
      field: "start",
      errorKey: "diffComments.pickerErrorLineNotInDiff",
      errorParams: { line: 8 },
    });

    // End line before start line.
    expect(
      validateDiffLinePickerInput({
        catalog,
        side: "additions",
        startInput: "4",
        endInput: "2",
      }),
    ).toEqual({
      ok: false,
      field: "end",
      errorKey: "diffComments.pickerErrorEndBeforeStart",
    });

    // Range spanning across a hunk gap (lines 5..12 absent).
    expect(
      validateDiffLinePickerInput({
        catalog,
        side: "additions",
        startInput: "4",
        endInput: "13",
      }),
    ).toEqual({
      ok: false,
      field: "end",
      errorKey: "diffComments.pickerErrorRangeGap",
      errorParams: { line: 5 },
    });

    // Empty diff side.
    const addedOnly = buildDiffLinePickerCatalog(
      parseFiles(ADDITIONS_ONLY_PATCH),
    );
    expect(
      validateDiffLinePickerInput({
        catalog: addedOnly,
        side: "deletions",
        startInput: "1",
        endInput: "1",
      }),
    ).toEqual({
      ok: false,
      field: "side",
      errorKey: "diffComments.pickerErrorNoLines",
    });
  });
});
