/**
 * Pure domain formatting and translation helpers for Pamu's Managed Worktrees feature:
 * - Shared `<repoName> · <bucket>` label formatting (from structured fields or managed paths)
 * - Shared `WorktreeRemovalBlocker` -> `worktreeManage.blockers.*` translation key mapping
 */

import type {
  ManagedWorktreeInfo,
  WorktreeRemovalBlocker,
} from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";
import { normalizeWorktreePath } from "@/lib/executionRoot";

const BLOCKER_TRANSLATION_KEYS: Record<
  WorktreeRemovalBlocker["kind"],
  TranslationKey
> = {
  creating: "worktreeManage.blockers.creating",
  active_turn: "worktreeManage.blockers.active_turn",
  queued_turn: "worktreeManage.blockers.queued_turn",
  pending_interaction: "worktreeManage.blockers.pending_interaction",
  active_terminal: "worktreeManage.blockers.active_terminal",
  removing: "worktreeManage.blockers.removing",
};

// Formats `<repoName> · <bucket>` from structured repo/bucket fields.
export function formatWorktreeLabelParts(
  worktree: Pick<ManagedWorktreeInfo, "repoName" | "bucket">,
): string {
  const repo = worktree.repoName.trim();
  const bucket = worktree.bucket.trim();
  if (repo && bucket) return `${repo} · ${bucket}`;
  return repo || bucket;
}

// Formats a managed worktree path `<root>/<bucket>/<repoName>` into `<repoName> · <bucket>`.
export function formatWorktreeLabel(
  worktreePath: string | null | undefined,
): string | null {
  const normalized = normalizeWorktreePath(worktreePath);
  if (!normalized) return null;
  const segments = normalized.split(/[\\/]+/).filter(Boolean);
  const repoName = segments[segments.length - 1];
  const bucket = segments[segments.length - 2];
  if (!repoName) return null;
  return formatWorktreeLabelParts({ repoName, bucket: bucket ?? "" });
}

// Maps a structured worktree removal blocker kind to its canonical `worktreeManage.blockers.*` translation key.
export function worktreeBlockerTranslationKey(
  kind: WorktreeRemovalBlocker["kind"],
): TranslationKey {
  return BLOCKER_TRANSLATION_KEYS[kind];
}
