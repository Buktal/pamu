/**
 * Pure domain model for Home Worktree create/reuse selection, custom Git branch validation,
 * reusable managed-worktree filtering, display labeling, creation progress state reduction,
 * and missing-worktree read-only / rebuild predicates.
 */

import type {
  CommandFailureCode,
  ManagedWorktreeInfo,
  PermissionMode,
  ThreadWorktreeStrategy,
  Workspace,
  WorktreeCreationRecord,
  WorktreeSetupDiagnosticCode,
} from "@pamu/contracts";
import { formatWorktreeLabel } from "@/features/workspace/worktreeShared";
import type { TranslationKey } from "@/i18n";
import {
  canRebuildMissingWorktree,
  isThreadWorktreeMissing,
} from "@/lib/executionRoot";
import type { ComposerRichDraftPayload } from "@/state";

export { canRebuildMissingWorktree, isThreadWorktreeMissing };

/** Maximum length permitted for user-entered custom Git branch names in the Home selector. */
export const MAX_WORKTREE_BRANCH_NAME_CHARS = 120;

/** Maximum length permitted for user-entered PR / MR references or URLs. */
export const MAX_PR_REFERENCE_CHARS = 512;

/** Discriminated selection state held by one Home draft for managed worktree placement. */
export type HomeWorktreeSelection =
  | { enabled: false }
  | {
      enabled: true;
      mode: "new";
      /** Selected start ref (`null` means current repository HEAD). */
      startRef: string | null;
      /** Optional custom branch name entered by the user (blank means auto `pamu/<8-hex>`). */
      branchName: string;
    }
  | {
      enabled: true;
      mode: "pr";
      /** Raw PR/MR reference (`#123`, `!45`, number, or GitHub PR / GitLab MR URL). */
      prReference: string;
    }
  | {
      enabled: true;
      mode: "existing";
      /** Selected managed worktree path to reuse, or `null` when none chosen yet. */
      worktreePath: string | null;
    };

/** Structured validation outcome for PR / MR reference inputs (mirrors Rust `parse_pull_request_reference`). */
export type PullRequestReferenceValidation =
  | {
      ok: true;
      reference: string;
      kind: "github" | "gitlab" | "number";
      number: number;
    }
  | { ok: false; reason: "empty" | "invalid" };

/** Structured validation outcome for optional custom Git branch names. */
export type WorktreeBranchNameValidation =
  | { ok: true; branchName: string | null }
  | {
      ok: false;
      reason: "invalid_chars" | "reserved" | "too_long";
    };

/** Snapshot of execution settings captured when launching a new-worktree thread from Home. */
export interface PendingCreationExecutionSettings {
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
}

/** UI phase of an in-flight or failed new-worktree thread launch on the Home stage. */
export type PendingWorktreeCreationPhase =
  "creating" | "running_setup" | "starting_session" | "failed" | "cancelled";

/** Complete state rendered by `WorktreeCreationStage` during creation and 3-way recovery. */
export interface PendingWorktreeCreationState {
  operationId: string;
  workspace: Workspace;
  startRef: string | null;
  branchName: string | null;
  prReference?: string | null;
  promptText: string;
  richDraft: ComposerRichDraftPayload | null;
  hasDraft: boolean;
  execution: PendingCreationExecutionSettings;
  phase: PendingWorktreeCreationPhase;
  output: string;
  resolvedBranchName: string | null;
  errorMessage: string | null;
  errorId: string | null;
  failureCode: CommandFailureCode | null;
  cancelling: boolean;
  activeSetupTerminalId?: string | null;
  cancellingSetup?: boolean;
}

// Returns the fresh default Home worktree selection (always disabled for every new draft).
export function createDefaultHomeWorktreeSelection(): HomeWorktreeSelection {
  return { enabled: false };
}

// Checks whether the active workspace is an available local Git repository eligible for Worktree controls.
export function isWorktreeToggleEligible(
  workspace: Workspace | null,
): workspace is Workspace {
  return Boolean(workspace?.available && workspace.isGitRepo);
}

// Validates an optional custom Git branch name against standard `git check-ref-format --branch` constraints.
export function validateWorktreeCustomBranchName(
  raw: string,
): WorktreeBranchNameValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, branchName: null };
  }
  if (trimmed.length > MAX_WORKTREE_BRANCH_NAME_CHARS) {
    return { ok: false, reason: "too_long" };
  }
  if (trimmed === "@" || trimmed === "HEAD") {
    return { ok: false, reason: "reserved" };
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.startsWith("-") ||
    trimmed.startsWith(".") ||
    trimmed.endsWith(".") ||
    trimmed.includes("//") ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    trimmed.endsWith(".lock")
  ) {
    return { ok: false, reason: "invalid_chars" };
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return { ok: false, reason: "invalid_chars" };
    }
  }
  if (/[~^:?*[\\]/.test(trimmed)) {
    return { ok: false, reason: "invalid_chars" };
  }
  const segments = trimmed.split("/");
  if (
    segments.some(
      (seg) =>
        seg.length === 0 ||
        seg.startsWith(".") ||
        seg.endsWith(".") ||
        seg.endsWith(".lock"),
    )
  ) {
    return { ok: false, reason: "invalid_chars" };
  }
  return { ok: true, branchName: trimmed };
}

// Parses a positive PR/MR number token without leading zeros or overflow.
function parsePositivePrNumber(digits: string): number | null {
  if (!/^[1-9]\d{0,9}$/.test(digits)) return null;
  const parsed = Number.parseInt(digits, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

// Validates a PR/MR reference (`#123`, `!45`, number, or GitHub PR / GitLab MR URL).
// Mirrors `core/runtime/src/pull_requests/reference.rs` for instant inline UI validation.
export function validatePullRequestReferenceInput(
  raw: string,
): PullRequestReferenceValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (trimmed.length > MAX_PR_REFERENCE_CHARS || /\s/.test(trimmed)) {
    return { ok: false, reason: "invalid" };
  }
  if (trimmed.startsWith("#")) {
    const num = parsePositivePrNumber(trimmed.slice(1));
    return num
      ? { ok: true, reference: trimmed, kind: "github", number: num }
      : { ok: false, reason: "invalid" };
  }
  if (trimmed.startsWith("!")) {
    const num = parsePositivePrNumber(trimmed.slice(1));
    return num
      ? { ok: true, reference: trimmed, kind: "gitlab", number: num }
      : { ok: false, reason: "invalid" };
  }
  const plain = parsePositivePrNumber(trimmed);
  if (plain) {
    return { ok: true, reference: trimmed, kind: "number", number: plain };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== "" ||
    !url.hostname
  ) {
    return { ok: false, reason: "invalid" };
  }
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return { ok: false, reason: "invalid" };
  }
  const ghIndex = segments.indexOf("pull");
  if (ghIndex === 2 && segments.length >= 4) {
    const num = parsePositivePrNumber(segments[3] ?? "");
    if (num) {
      return { ok: true, reference: trimmed, kind: "github", number: num };
    }
  }
  const glDashIndex = segments.findIndex(
    (seg, idx) => seg === "-" && segments[idx + 1] === "merge_requests",
  );
  if (glDashIndex >= 2 && segments.length >= glDashIndex + 3) {
    const num = parsePositivePrNumber(segments[glDashIndex + 2] ?? "");
    if (num) {
      return { ok: true, reference: trimmed, kind: "gitlab", number: num };
    }
  }
  const glLegacyIndex = segments.indexOf("merge_requests");
  if (glLegacyIndex >= 2 && segments.length >= glLegacyIndex + 2) {
    const num = parsePositivePrNumber(segments[glLegacyIndex + 1] ?? "");
    if (num) {
      return { ok: true, reference: trimmed, kind: "gitlab", number: num };
    }
  }
  return { ok: false, reason: "invalid" };
}

// Formats a concise trigger pill label (`PR #123` / `MR !45` / `#123`) for a PR/MR checkout selection.
export function formatPullRequestSelectionTriggerLabel(
  raw: string,
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = validatePullRequestReferenceInput(trimmed);
  if (parsed.ok) {
    if (parsed.kind === "github") return `PR #${parsed.number}`;
    if (parsed.kind === "gitlab") return `MR !${parsed.number}`;
    return `#${parsed.number}`;
  }
  return trimmed;
}

// Filters reconciled managed worktrees down to healthy entries that can safely host a new thread.
export function filterReusableWorktrees(
  worktrees: readonly ManagedWorktreeInfo[],
): ManagedWorktreeInfo[] {
  return worktrees.filter(
    (item) =>
      !item.prunable && (item.health === "ready" || item.health === "orphan"),
  );
}

// Formats a managed worktree path `<root>/<bucket>/<repoName>` into a compact `<repoName> · <bucket>` label.
export const formatWorktreeDisplayLabel = formatWorktreeLabel;

// Converts the Home worktree selection into the Rust-exported `ThreadWorktreeStrategy` wire payload.
export function buildThreadWorktreeStrategy(
  selection: HomeWorktreeSelection,
  operationId?: string | null,
): ThreadWorktreeStrategy {
  if (!selection.enabled || selection.mode === "pr") {
    return { mode: "workspace_root" };
  }
  if (selection.mode === "existing") {
    if (!selection.worktreePath) {
      return { mode: "workspace_root" };
    }
    return {
      mode: "existing_worktree",
      worktreePath: selection.worktreePath,
    };
  }
  const validated = validateWorktreeCustomBranchName(selection.branchName);
  return {
    mode: "new_worktree",
    operationId: operationId ?? null,
    startRef: selection.startRef,
    branchName: validated.ok ? validated.branchName : null,
  };
}

// Merges a live backend `WorktreeCreationRecord` into matching pending creation state without touching foreign ops.
export function applyCreationProgressRecord(
  current: PendingWorktreeCreationState,
  record: WorktreeCreationRecord,
): PendingWorktreeCreationState {
  if (record.operationId !== current.operationId) {
    return current;
  }
  const nextBranch = record.branchName?.trim() || current.resolvedBranchName;
  const nextOutput =
    record.output.length >= current.output.length
      ? record.output
      : current.output;

  if (record.phase === "creating") {
    return {
      ...current,
      resolvedBranchName: nextBranch,
      output: nextOutput,
    };
  }
  if (record.phase === "completed") {
    return {
      ...current,
      phase: current.phase === "creating" ? "starting_session" : current.phase,
      resolvedBranchName: nextBranch,
      output: nextOutput,
    };
  }
  return {
    ...current,
    phase: record.phase === "cancelled" ? "cancelled" : "failed",
    resolvedBranchName: nextBranch,
    output: nextOutput,
    failureCode: record.failureCode ?? current.failureCode,
    cancelling: false,
  };
}

// Maps each backend `WorktreeSetupDiagnosticCode` to a localized warning message key.
export function worktreeSetupDiagnosticTranslationKey(
  code: WorktreeSetupDiagnosticCode,
): TranslationKey {
  switch (code) {
    case "symlink_rejected":
      return "worktreeFlow.setupDiagnosticSymlink";
    case "config_too_large":
      return "worktreeFlow.setupDiagnosticTooLarge";
    case "read_failed":
      return "worktreeFlow.setupDiagnosticReadFailed";
    case "invalid_json":
      return "worktreeFlow.setupDiagnosticInvalidJson";
    case "empty_command":
      return "worktreeFlow.setupDiagnosticEmptyCommand";
    case "command_too_long":
      return "worktreeFlow.setupDiagnosticCommandTooLong";
    case "invalid_control_chars":
      return "worktreeFlow.setupDiagnosticControlChars";
  }
}
