/**
 * Pure line-catalog, range-summary, initial-selection, and form-validation helpers for
 * `DiffLinePickerDialog`, backed by `extractDiffLineCatalog`.
 */
import type { FileDiffMetadata } from "@pierre/diffs";
import {
  type DiffCommentSide,
  type DiffLineRange,
  extractDiffLineCatalog,
} from "./diffCommentModel";

/** Sorted available line numbers and sides extracted from parsed diff metadata. */
export interface DiffLinePickerCatalog {
  additions: readonly number[];
  deletions: readonly number[];
  additionSet: ReadonlySet<number>;
  deletionSet: ReadonlySet<number>;
  availableSides: readonly DiffCommentSide[];
  defaultSide: DiffCommentSide | null;
}

type DiffLinePickerErrorKey =
  | "diffComments.pickerErrorNoLines"
  | "diffComments.pickerErrorInvalidLine"
  | "diffComments.pickerErrorLineNotInDiff"
  | "diffComments.pickerErrorEndBeforeStart"
  | "diffComments.pickerErrorRangeGap";

type DiffLinePickerValidationResult =
  | {
      ok: true;
      range: DiffLineRange;
    }
  | {
      ok: false;
      field: "side" | "start" | "end";
      errorKey: DiffLinePickerErrorKey;
      errorParams?: Record<string, number | string>;
    };

// Builds a sorted line-picker catalog from parsed `@pierre/diffs` metadata.
export function buildDiffLinePickerCatalog(
  fileDiffs: readonly FileDiffMetadata[] | null,
): DiffLinePickerCatalog {
  if (!fileDiffs || fileDiffs.length === 0) {
    return {
      additions: [],
      deletions: [],
      additionSet: new Set(),
      deletionSet: new Set(),
      availableSides: [],
      defaultSide: null,
    };
  }
  const catalog = extractDiffLineCatalog(fileDiffs);
  const additions = [...catalog.additions].sort((a, b) => a - b);
  const deletions = [...catalog.deletions].sort((a, b) => a - b);
  const availableSides: DiffCommentSide[] = [];
  if (additions.length > 0) availableSides.push("additions");
  if (deletions.length > 0) availableSides.push("deletions");
  return {
    additions,
    deletions,
    additionSet: catalog.additions,
    deletionSet: catalog.deletions,
    availableSides,
    defaultSide: availableSides[0] ?? null,
  };
}

// Returns the sorted valid 1-based line numbers for one diff side.
export function getDiffPickerSideLines(
  catalog: DiffLinePickerCatalog,
  side: DiffCommentSide,
): readonly number[] {
  return side === "deletions" ? catalog.deletions : catalog.additions;
}

// Formats a sorted ascending list of 1-based line numbers into compact contiguous ranges (e.g. `1–4, 10–15`).
export function formatValidLineRangesSummary(lines: readonly number[]): string {
  if (lines.length === 0) return "";
  const segments: string[] = [];
  let rangeStart = lines[0] ?? 0;
  let rangeEnd = rangeStart;
  for (let i = 1; i < lines.length; i += 1) {
    const current = lines[i] ?? rangeEnd;
    if (current === rangeEnd + 1) {
      rangeEnd = current;
      continue;
    }
    segments.push(
      rangeStart === rangeEnd ? `${rangeStart}` : `${rangeStart}–${rangeEnd}`,
    );
    rangeStart = current;
    rangeEnd = current;
  }
  segments.push(
    rangeStart === rangeEnd ? `${rangeStart}` : `${rangeStart}–${rangeEnd}`,
  );
  return segments.join(", ");
}

// Resolves initial side and line inputs when opening the line picker dialog.
export function resolveInitialLinePickerState(
  catalog: DiffLinePickerCatalog,
  initialRange?: DiffLineRange | null,
): {
  side: DiffCommentSide;
  startInput: string;
  endInput: string;
} {
  const initialSideValid =
    initialRange && catalog.availableSides.includes(initialRange.side);
  const side: DiffCommentSide = initialSideValid
    ? initialRange.side
    : (catalog.defaultSide ?? "additions");
  const sideLines = getDiffPickerSideLines(catalog, side);
  const sideSet =
    side === "deletions" ? catalog.deletionSet : catalog.additionSet;

  if (
    initialRange &&
    initialSideValid &&
    sideSet.has(initialRange.startLine) &&
    sideSet.has(initialRange.endLine)
  ) {
    return {
      side,
      startInput: String(initialRange.startLine),
      endInput: String(initialRange.endLine),
    };
  }
  const firstLine = sideLines[0];
  const lineText = firstLine !== undefined ? String(firstLine) : "";
  return {
    side,
    startInput: lineText,
    endInput: lineText,
  };
}

// Parses a trimmed user input string as a strict positive 1-based integer.
function parsePositiveLineNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

// Validates side, start line, and optional end line against the active diff catalog.
export function validateDiffLinePickerInput(params: {
  catalog: DiffLinePickerCatalog;
  side: DiffCommentSide;
  startInput: string;
  endInput: string;
}): DiffLinePickerValidationResult {
  const { catalog, side, startInput, endInput } = params;
  const sideSet =
    side === "deletions" ? catalog.deletionSet : catalog.additionSet;
  if (sideSet.size === 0) {
    return {
      ok: false,
      field: "side",
      errorKey: "diffComments.pickerErrorNoLines",
    };
  }

  const startLine = parsePositiveLineNumber(startInput);
  if (startLine === null) {
    return {
      ok: false,
      field: "start",
      errorKey: "diffComments.pickerErrorInvalidLine",
    };
  }
  if (!sideSet.has(startLine)) {
    return {
      ok: false,
      field: "start",
      errorKey: "diffComments.pickerErrorLineNotInDiff",
      errorParams: { line: startLine },
    };
  }

  const trimmedEnd = endInput.trim();
  if (trimmedEnd.length === 0) {
    return {
      ok: true,
      range: { side, startLine, endLine: startLine },
    };
  }

  const endLine = parsePositiveLineNumber(trimmedEnd);
  if (endLine === null) {
    return {
      ok: false,
      field: "end",
      errorKey: "diffComments.pickerErrorInvalidLine",
    };
  }
  if (endLine < startLine) {
    return {
      ok: false,
      field: "end",
      errorKey: "diffComments.pickerErrorEndBeforeStart",
    };
  }
  if (!sideSet.has(endLine)) {
    return {
      ok: false,
      field: "end",
      errorKey: "diffComments.pickerErrorLineNotInDiff",
      errorParams: { line: endLine },
    };
  }
  for (let line = startLine; line <= endLine; line += 1) {
    if (!sideSet.has(line)) {
      return {
        ok: false,
        field: "end",
        errorKey: "diffComments.pickerErrorRangeGap",
        errorParams: { line },
      };
    }
  }

  return {
    ok: true,
    range: { side, startLine, endLine },
  };
}
