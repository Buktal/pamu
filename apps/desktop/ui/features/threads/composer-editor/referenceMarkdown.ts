/**
 * Canonical Markdown relative-link serialization, validation-issue mapping, and helper utilities
 * for structured workspace references inside the composer and sent user message rows.
 */
import type {
  WorkspaceReference,
  WorkspaceReferenceIssue,
  WorkspaceReferenceKind,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { uniqBy } from "es-toolkit";
import type { TranslationKey } from "@/i18n";

/** Shared Lexical update tag suppressing user-edit feedback loops on programmatic draft loads. */
export const PROGRAMMATIC_UPDATE_TAG = "pamu-composer-programmatic";

// Returns whether a workspace reference kind represents virtual context rather than a filesystem path.
export function isVirtualWorkspaceReferenceKind(
  kind: WorkspaceReferenceKind,
): boolean {
  return kind === "git_diff" || kind === "git_branch" || kind === "terminal";
}

// Normalizes an untrusted serialized workspace reference kind to a valid `WorkspaceReferenceKind`.
export function normalizeWorkspaceReferenceKind(
  kind: unknown,
): WorkspaceReferenceKind {
  switch (kind) {
    case "directory":
    case "git_diff":
    case "git_branch":
    case "terminal":
      return kind;
    default:
      return "file";
  }
}

// Escapes Markdown link-label metacharacters without altering readable display text.
function escapeMarkdownLabel(label: string): string {
  return label
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

// Escapes Markdown destination characters that could prematurely terminate inline links.
function escapeMarkdownDestination(destination: string): string {
  return destination
    .replace(/\\/g, "\\\\")
    .replace(/\)/g, "\\)")
    .replace(/>/g, "\\>");
}

// Normalizes a workspace-relative path to clean POSIX forward-slash form without leading `./`.
export function normalizeWorkspaceRelativePath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

// Formats a structured workspace reference as a clean Markdown relative link `[label](./relativePath)` or `@label` for virtual context.
export function buildWorkspaceReferenceMarkdown(
  reference: Pick<WorkspaceReference, "relativePath" | "label" | "kind">,
): string {
  const cleaned = normalizeWorkspaceRelativePath(reference.relativePath);
  const label = reference.label.trim() || cleaned;
  if (isVirtualWorkspaceReferenceKind(reference.kind)) {
    return label.startsWith("@") ? label : `@${label}`;
  }
  const destination =
    reference.kind === "directory" ? `./${cleaned}/` : `./${cleaned}`;
  return `[${escapeMarkdownLabel(label)}](${escapeMarkdownDestination(destination)})`;
}

// Extracts the display basename from a workspace-relative path.
export function workspaceReferenceLabelFromPath(relativePath: string): string {
  const cleaned = normalizeWorkspaceRelativePath(relativePath);
  const segments = cleaned.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? cleaned;
}

// Maps a backend `WorkspaceReferenceIssue` code to its localized i18n translation key.
export function workspaceReferenceIssueMessageKey(
  issue: WorkspaceReferenceIssue,
): TranslationKey {
  switch (issue) {
    case "missing":
      return "composer.refIssueMissing";
    case "out_of_workspace":
      return "composer.refIssueOutOfWorkspace";
    case "unreadable":
      return "composer.refIssueUnreadable";
  }
}

// Maps batch validation results to a lookup table of invalid `relativePath -> WorkspaceReferenceIssue`.
export function buildInvalidReferenceIssueMap(
  validations: readonly WorkspaceReferenceValidation[],
): Map<string, WorkspaceReferenceIssue> {
  const issues = new Map<string, WorkspaceReferenceIssue>();
  for (const item of validations) {
    if (!item.valid) {
      const issue = item.issue ?? "missing";
      issues.set(item.relativePath, issue);
      issues.set(normalizeWorkspaceRelativePath(item.relativePath), issue);
    }
  }
  return issues;
}

// Deduplicates structured workspace references by normalized relative path while preserving insertion order.
export function deduplicateWorkspaceReferences(
  references: readonly WorkspaceReference[],
): WorkspaceReference[] {
  const normalized: WorkspaceReference[] = [];
  for (const ref of references) {
    const key = normalizeWorkspaceRelativePath(ref.relativePath);
    if (!key) continue;
    normalized.push({
      relativePath: key,
      label: ref.label.trim() || workspaceReferenceLabelFromPath(key),
      kind: ref.kind,
    });
  }
  return uniqBy(normalized, (ref) => ref.relativePath);
}
