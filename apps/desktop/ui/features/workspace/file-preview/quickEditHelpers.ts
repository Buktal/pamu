/**
 * Pure helper utilities for inline quick-edit keyboard indentation, edit-state transitions,
 * and read-only eligibility reason resolution.
 */
import type { WorkspaceFilePreview } from "@pamu/contracts";
import { utf8ByteLength } from "@/lib/utils";
import type { ClassifiedFilePreview } from "./filePreviewModel";

// Counts retained display content rather than the original disk size of truncated previews.
export function previewPayloadBytes(preview: WorkspaceFilePreview): number {
  if (preview.kind === "text") return utf8ByteLength(preview.content);
  if (preview.kind === "image" || preview.kind === "document") {
    return preview.dataBase64.length;
  }
  return 0;
}

export interface WorkspaceFileEditState {
  draftContent: string;
  baseContent: string;
  baseSha256: string | null;
  baseModifiedUnixMs: number | null;
  saving: boolean;
  saveError: string | null;
  conflict: boolean;
}

export interface SaveFileTabResult {
  ok: boolean;
  conflict?: boolean;
  error?: string;
}

// Returns whether a preview tab currently holds unsaved inline edits.
export function isTabDirty(tab: {
  edit: WorkspaceFileEditState | null;
}): boolean {
  return tab.edit !== null && tab.edit.draftContent !== tab.edit.baseContent;
}

// Returns whether a loaded preview payload is eligible for inline UTF-8 editing.
export function isPreviewEditable(
  preview: WorkspaceFilePreview | null,
): preview is Extract<WorkspaceFilePreview, { kind: "text" }> {
  return preview !== null && preview.kind === "text" && !preview.truncated;
}

const INDENT_UNIT = "  ";

export interface TextEditRangeResult {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

// Inserts two spaces at the caret or prefixes every selected line on Tab.
export function applyTabIndent(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): TextEditRangeResult {
  if (selectionStart === selectionEnd) {
    return {
      value:
        value.slice(0, selectionStart) +
        INDENT_UNIT +
        value.slice(selectionEnd),
      selectionStart: selectionStart + INDENT_UNIT.length,
      selectionEnd: selectionEnd + INDENT_UNIT.length,
    };
  }
  const lineStart = value.lastIndexOf("\n", selectionStart - 1) + 1;
  const blockEnd =
    selectionEnd > lineStart && value[selectionEnd - 1] === "\n"
      ? selectionEnd - 1
      : selectionEnd;
  const lines = value.slice(lineStart, blockEnd).split("\n");
  const indented = lines.map((line) => `${INDENT_UNIT}${line}`).join("\n");
  return {
    value: value.slice(0, lineStart) + indented + value.slice(blockEnd),
    selectionStart: selectionStart + INDENT_UNIT.length,
    selectionEnd: selectionEnd + lines.length * INDENT_UNIT.length,
  };
}

// Removes up to two leading spaces (or one leading tab) from the current or selected lines on Shift+Tab.
export function applyShiftTabOutdent(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): TextEditRangeResult {
  const lineStart = value.lastIndexOf("\n", selectionStart - 1) + 1;
  const blockEnd =
    selectionEnd > lineStart && value[selectionEnd - 1] === "\n"
      ? selectionEnd - 1
      : selectionEnd;
  const lines = value.slice(lineStart, blockEnd).split("\n");
  let firstRemoved = 0;
  let totalRemoved = 0;
  const outdented = lines.map((line, index) => {
    let removed = 0;
    if (line.startsWith(INDENT_UNIT)) removed = INDENT_UNIT.length;
    else if (line.startsWith("\t") || line.startsWith(" ")) removed = 1;
    if (index === 0) firstRemoved = removed;
    totalRemoved += removed;
    return line.slice(removed);
  });
  if (totalRemoved === 0) {
    return { value, selectionStart, selectionEnd };
  }
  return {
    value:
      value.slice(0, lineStart) + outdented.join("\n") + value.slice(blockEnd),
    selectionStart: Math.max(lineStart, selectionStart - firstRemoved),
    selectionEnd: Math.max(lineStart, selectionEnd - totalRemoved),
  };
}

// Builds a clean initial edit state snapshot from an editable text preview payload.
export function createEditStateFromPreview(
  preview: Extract<WorkspaceFilePreview, { kind: "text" }>,
): WorkspaceFileEditState {
  return {
    draftContent: preview.content,
    baseContent: preview.content,
    baseSha256: preview.contentSha256,
    baseModifiedUnixMs: preview.modifiedUnixMs,
    saving: false,
    saveError: null,
    conflict: false,
  };
}

// Updates a tab after a successful atomic write while preserving any newer keystrokes typed mid-flight.
export function applySavedPreviewToTab<
  TTab extends { edit: WorkspaceFileEditState | null; status: unknown },
>(
  tab: TTab,
  updated: WorkspaceFilePreview,
  sentContent: string,
  payloadBytes: number,
): TTab {
  return {
    ...tab,
    status: { kind: "ready", preview: updated, payloadBytes },
    edit:
      tab.edit && updated.kind === "text"
        ? {
            ...tab.edit,
            draftContent:
              tab.edit.draftContent === sentContent
                ? updated.content
                : tab.edit.draftContent,
            baseContent: updated.content,
            baseSha256: updated.contentSha256,
            baseModifiedUnixMs: updated.modifiedUnixMs,
            saving: false,
            saveError: null,
            conflict: false,
          }
        : null,
  };
}

export type PreviewEditDisabledReasonKey =
  | "files.editDisabledTruncated"
  | "files.editDisabledBinary"
  | "files.editDisabledImage"
  | "files.editDisabledDocument";

// Resolves the i18n key explaining why a classified file preview cannot enter inline edit mode.
export function resolvePreviewEditDisabledReason(
  classified: ClassifiedFilePreview | null,
): PreviewEditDisabledReasonKey | null {
  if (!classified) return null;
  if (classified.kind === "binary") return "files.editDisabledBinary";
  if (classified.kind === "image" || classified.kind === "too_large_image") {
    return "files.editDisabledImage";
  }
  if (
    classified.kind === "document" ||
    classified.kind === "too_large_document"
  ) {
    return "files.editDisabledDocument";
  }
  if (classified.truncated) return "files.editDisabledTruncated";
  return null;
}

const MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Meta",
  "Alt",
  "AltGraph",
  "CapsLock",
]);

export interface QuickEditorKeyInput {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  escapeArmed: boolean;
  saving: boolean;
}

export type QuickEditorKeyAction =
  | { kind: "save"; nextEscapeArmed: false }
  | { kind: "arm_escape"; nextEscapeArmed: true }
  | { kind: "cancel"; nextEscapeArmed: false }
  | { kind: "release_focus"; nextEscapeArmed: false }
  | {
      kind: "indent";
      direction: "indent" | "outdent";
      nextEscapeArmed: false;
    }
  | { kind: "noop"; nextEscapeArmed: boolean };

// Resolves quick-editor keyboard shortcuts and two-step Escape-then-Tab focus release transitions.
export function resolveQuickEditorKeyAction(
  input: QuickEditorKeyInput,
): QuickEditorKeyAction {
  if ((input.metaKey || input.ctrlKey) && input.key.toLowerCase() === "s") {
    return { kind: "save", nextEscapeArmed: false };
  }
  if (input.key === "Escape") {
    if (input.saving) {
      return { kind: "noop", nextEscapeArmed: false };
    }
    return input.escapeArmed
      ? { kind: "cancel", nextEscapeArmed: false }
      : { kind: "arm_escape", nextEscapeArmed: true };
  }
  if (input.key === "Tab") {
    if (input.escapeArmed) {
      return { kind: "release_focus", nextEscapeArmed: false };
    }
    if (input.metaKey || input.ctrlKey || input.altKey) {
      return { kind: "noop", nextEscapeArmed: false };
    }
    return {
      kind: "indent",
      direction: input.shiftKey ? "outdent" : "indent",
      nextEscapeArmed: false,
    };
  }
  if (MODIFIER_KEYS.has(input.key)) {
    return { kind: "noop", nextEscapeArmed: input.escapeArmed };
  }
  return { kind: "noop", nextEscapeArmed: false };
}
