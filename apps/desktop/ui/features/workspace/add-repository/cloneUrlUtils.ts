/** Pure URL validation, target path composition, and clone error helpers for Add Repository. */
import type { GitCloneFailureKind } from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";

const SCP_SSH_PATTERN = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+:.+$/;
const SCHEME_PATTERN = /^(https?|ssh|git):\/\/.+$/i;

/** Validates whether a raw user-entered Git repository URL uses a supported remote format. */
export function isValidCloneUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || /\s/.test(trimmed)) {
    return false;
  }
  return SCHEME_PATTERN.test(trimmed) || SCP_SSH_PATTERN.test(trimmed);
}

/** Derives a safe local folder name from a Git repository URL (for example `pamu` from `.../pamu.git`). */
export function deriveFolderNameFromUrl(raw: string): string {
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const lastSlash = Math.max(
    trimmed.lastIndexOf("/"),
    trimmed.lastIndexOf(":"),
  );
  const segment = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
  const withoutGit = segment.endsWith(".git") ? segment.slice(0, -4) : segment;
  return withoutGit.trim();
}

/** Checks that a user-entered folder name is a single safe directory segment. */
export function isValidFolderName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  return !/[\\/\0]/.test(trimmed);
}

/** Joins a parent directory path and child folder name while preserving platform separators. */
export function joinCloneTargetPath(
  parentDir: string,
  folderName: string,
): string {
  const base = parentDir.trim().replace(/[\\/]+$/, "");
  const child = folderName.trim();
  if (!base || !child) return "";
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base}${sep}${child}`;
}

/** Extracts a clamped 0..100 percentage from a `git clone --progress` line when present. */
export function parseCloneProgressPercent(line: string): number | null {
  const match = /\b(\d{1,3})%/.exec(line);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  if (Number.isNaN(parsed)) return null;
  return Math.max(0, Math.min(100, parsed));
}

/** Maps a structured backend `GitCloneFailureKind` to a concise localized guidance key. */
export function cloneFailureTranslationKey(
  kind: GitCloneFailureKind | null,
): TranslationKey {
  switch (kind) {
    case "auth_failed":
      return "addRepository.failureAuthFailed";
    case "permission_denied":
      return "addRepository.failurePermissionDenied";
    case "host_key_unverified":
      return "addRepository.failureHostKeyUnverified";
    case "remote_unreachable":
      return "addRepository.failureRemoteUnreachable";
    case "target_not_empty":
      return "addRepository.failureTargetNotEmpty";
    case "invalid_url":
      return "addRepository.failureInvalidUrl";
    case "invalid_target":
      return "addRepository.failureInvalidTargetPath";
    case "git_unavailable":
      return "addRepository.failureGitNotInstalled";
    case "timeout":
      return "addRepository.failureTimedOut";
    default:
      return "addRepository.failureFailed";
  }
}
