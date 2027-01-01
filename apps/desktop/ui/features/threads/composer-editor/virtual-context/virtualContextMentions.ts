/**
 * Virtual `@` context mention definitions (`@git`, `@diff`, `@branch`, `@terminal`),
 * query filtering, and bounded Markdown block resolution using existing Git IPC commands
 * and the active terminal scrollback tail registry.
 */

import type {
  GitChangeEntry,
  GitDiffScope,
  GitStatusSnapshot,
  WorkspaceReference,
  WorkspaceReferenceKind,
} from "@pamu/contracts";
import { getGitDiff, getGitStatus } from "@/agent/client";
import type { TranslationKey } from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { readActiveTerminalTail } from "@/state";

/** Maximum characters emitted inside one resolved virtual context Markdown block. */
export const MAX_VIRTUAL_CONTEXT_CHARS = 16_384;

const MAX_DIFF_FILES_PER_MENTION = 12;
const MAX_LABEL_CHARS = 48;

export type VirtualMentionId = "git" | "diff" | "branch" | "terminal";

export interface VirtualMentionEntry {
  id: VirtualMentionId;
  relativePath: string;
  label: string;
  kind: WorkspaceReferenceKind;
  descriptionKey: TranslationKey;
  keywords: readonly string[];
}

export type VirtualMentionResolution =
  | {
      status: "resolved";
      reference: WorkspaceReference;
      markdownBlock: string;
      truncated: boolean;
    }
  | {
      status: "empty";
      noticeKey: TranslationKey;
    };

export const VIRTUAL_MENTION_ENTRIES: readonly VirtualMentionEntry[] = [
  {
    id: "git",
    relativePath: "@git",
    label: "@git",
    kind: "git_diff",
    descriptionKey: "composer.mentionVirtualGitDesc",
    keywords: ["git", "status", "changes"],
  },
  {
    id: "diff",
    relativePath: "@diff",
    label: "@diff",
    kind: "git_diff",
    descriptionKey: "composer.mentionVirtualDiffDesc",
    keywords: ["diff", "git", "changes", "patch"],
  },
  {
    id: "branch",
    relativePath: "@branch",
    label: "@branch",
    kind: "git_branch",
    descriptionKey: "composer.mentionVirtualBranchDesc",
    keywords: ["branch", "git", "head", "upstream"],
  },
  {
    id: "terminal",
    relativePath: "@terminal",
    label: "@terminal",
    kind: "terminal",
    descriptionKey: "composer.mentionVirtualTerminalDesc",
    keywords: ["terminal", "shell", "output", "console"],
  },
];

// Filters virtual context mentions against the active `@query` with prefix matches ranked first.
export function filterVirtualMentionEntries(
  query: string,
): VirtualMentionEntry[] {
  const normalized = query.trim().toLowerCase().replace(/^@+/, "");
  if (normalized.length === 0) {
    return [...VIRTUAL_MENTION_ENTRIES];
  }

  const prefixMatches: VirtualMentionEntry[] = [];
  const substringMatches: VirtualMentionEntry[] = [];
  for (const entry of VIRTUAL_MENTION_ENTRIES) {
    if (
      entry.id.startsWith(normalized) ||
      entry.keywords.some((kw) => kw.startsWith(normalized))
    ) {
      prefixMatches.push(entry);
    } else if (
      entry.id.includes(normalized) ||
      entry.keywords.some((kw) => kw.includes(normalized))
    ) {
      substringMatches.push(entry);
    }
  }
  return [...prefixMatches, ...substringMatches];
}

// Computes the shortest backtick fence guaranteed not to collide with backticks inside `body`.
function computeFence(body: string): string {
  let maxRun = 2;
  const matches = body.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) {
        maxRun = run.length;
      }
    }
  }
  return "`".repeat(maxRun + 1);
}

// Bounds text to `MAX_VIRTUAL_CONTEXT_CHARS` without splitting a UTF-16 surrogate pair.
function boundContextBody(raw: string): { body: string; truncated: boolean } {
  const trimmed = raw.trimEnd();
  if (trimmed.length <= MAX_VIRTUAL_CONTEXT_CHARS) {
    return { body: trimmed, truncated: false };
  }
  let cut = MAX_VIRTUAL_CONTEXT_CHARS;
  const prevCode = trimmed.charCodeAt(cut - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    cut -= 1;
  }
  return {
    body: `${trimmed.slice(0, cut)}\n... [truncated]`,
    truncated: true,
  };
}

// Wraps a resolved context body inside a collision-safe fenced Markdown block.
function wrapFencedBlock(
  info: string,
  rawBody: string,
  alreadyTruncated = false,
): { markdownBlock: string; truncated: boolean } {
  const bounded = boundContextBody(rawBody);
  const body =
    alreadyTruncated && !bounded.body.startsWith("... [truncated]")
      ? `... [truncated]\n${bounded.body}`
      : bounded.body;
  const fence = computeFence(body);
  return {
    markdownBlock: `${fence}${info}\n${body}\n${fence}`,
    truncated: alreadyTruncated || bounded.truncated,
  };
}

// Sanitizes a label for inclusion in a Markdown code-fence info string.
function sanitizeInfoLabel(label: string): string | null {
  const cleaned = label
    .replace(/[`\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_LABEL_CHARS
    ? `${cleaned.slice(0, MAX_LABEL_CHARS - 1)}…`
    : cleaned;
}

// Formats Git branch metadata from a `GitStatusSnapshot` into readable text lines.
function formatBranchSummary(snapshot: GitStatusSnapshot): string {
  const { summary } = snapshot;
  const headLabel = summary.currentBranch
    ? summary.currentBranch
    : summary.detachedHead
      ? `detached HEAD (${summary.headOid?.slice(0, 8) ?? "unknown"})`
      : "unknown";
  const lines = [`Branch: ${headLabel}`];
  if (summary.upstreamBranch) {
    lines.push(
      `Upstream: ${summary.upstreamBranch} (ahead ${summary.aheadCount}, behind ${summary.behindCount})`,
    );
  }
  if (summary.defaultBranch) {
    lines.push(`Default branch: ${summary.defaultBranch}`);
  }
  lines.push(
    `Working tree: ${summary.dirty ? "dirty" : "clean"} (staged ${summary.stagedCount}, unstaged ${summary.unstagedCount}, conflicted ${summary.conflictedCount}, +${summary.totalAdditions}/-${summary.totalDeletions})`,
  );
  if (summary.headCommitMessage) {
    const firstLine = summary.headCommitMessage.split(/\r?\n/)[0]?.trim();
    if (firstLine) {
      lines.push(`HEAD commit: ${firstLine}`);
    }
  }
  return lines.join("\n");
}

// Formats a concise status header listing staged and unstaged workspace paths.
function formatGitStatusHeader(snapshot: GitStatusSnapshot): string {
  const lines = [formatBranchSummary(snapshot)];
  const appendList = (title: string, entries: readonly GitChangeEntry[]) => {
    if (entries.length === 0) return;
    lines.push(`${title}:`);
    for (const item of entries.slice(0, MAX_DIFF_FILES_PER_MENTION)) {
      lines.push(
        `  ${item.kind} ${item.path} (+${item.additions}/-${item.deletions})`,
      );
    }
    if (entries.length > MAX_DIFF_FILES_PER_MENTION) {
      lines.push(`  ... (${entries.length - MAX_DIFF_FILES_PER_MENTION} more)`);
    }
  };
  appendList("Staged", snapshot.staged);
  appendList("Unstaged", snapshot.unstaged);
  return lines.join("\n");
}

// Collects bounded unified diffs across staged and unstaged Git changes.
async function collectBoundedGitPatches(
  workspaceId: string,
  worktreePath: string | null,
  snapshot: GitStatusSnapshot,
): Promise<{ patchText: string; truncated: boolean }> {
  const targets: Array<{ path: string; scope: GitDiffScope }> = [
    ...snapshot.staged.map((item) => ({
      path: item.path,
      scope: "staged" as const,
    })),
    ...snapshot.unstaged.map((item) => ({
      path: item.path,
      scope: "unstaged" as const,
    })),
  ];
  const capped = targets.slice(0, MAX_DIFF_FILES_PER_MENTION);
  let truncated = targets.length > capped.length;
  const chunks: string[] = [];
  let charCount = 0;

  for (const target of capped) {
    if (charCount >= MAX_VIRTUAL_CONTEXT_CHARS) {
      truncated = true;
      break;
    }
    try {
      const diff = await getGitDiff({
        workspaceId,
        worktreePath,
        path: target.path,
        scope: target.scope,
      });
      const chunk = diff.isBinary
        ? `# ${target.path} (${target.scope}, binary file)`
        : diff.patch.trim();
      if (!chunk) continue;
      chunks.push(chunk);
      charCount += chunk.length + 2;
      if (diff.truncated) truncated = true;
    } catch {
      // Skip individual unreadable diffs while preserving remaining changes.
    }
  }
  return { patchText: chunks.join("\n\n"), truncated };
}

// Resolves a selected virtual `@` context mention into a bounded Markdown block or non-blocking empty notice.
export async function resolveVirtualMentionContext(params: {
  entry: VirtualMentionEntry;
  workspaceId: string;
  worktreePath: string | null;
}): Promise<VirtualMentionResolution> {
  const reference: WorkspaceReference = {
    relativePath: params.entry.relativePath,
    label: params.entry.label,
    kind: params.entry.kind,
  };

  if (params.entry.id === "terminal") {
    const rootKey = buildExecutionRootKey(
      params.workspaceId,
      params.worktreePath,
    );
    const tail = readActiveTerminalTail(rootKey);
    if (!tail) {
      return {
        status: "empty",
        noticeKey: "composer.mentionTerminalUnavailable",
      };
    }
    if (tail.text.trim().length === 0) {
      return { status: "empty", noticeKey: "composer.mentionTerminalEmpty" };
    }
    const safeLabel = sanitizeInfoLabel(tail.label);
    const info = safeLabel ? `terminal (${safeLabel})` : "terminal";
    const wrapped = wrapFencedBlock(info, tail.text, tail.truncated);
    return { status: "resolved", reference, ...wrapped };
  }

  let snapshot: GitStatusSnapshot;
  try {
    snapshot = await getGitStatus(params.workspaceId, params.worktreePath);
  } catch {
    return { status: "empty", noticeKey: "composer.mentionGitNotRepo" };
  }
  if (!snapshot.summary.available) {
    return { status: "empty", noticeKey: "composer.mentionGitNotRepo" };
  }

  if (params.entry.id === "branch") {
    const wrapped = wrapFencedBlock("text", formatBranchSummary(snapshot));
    return { status: "resolved", reference, ...wrapped };
  }

  if (snapshot.staged.length === 0 && snapshot.unstaged.length === 0) {
    return { status: "empty", noticeKey: "composer.mentionGitNoChanges" };
  }

  const { patchText, truncated } = await collectBoundedGitPatches(
    params.workspaceId,
    params.worktreePath,
    snapshot,
  );
  if (params.entry.id === "git") {
    const header = formatGitStatusHeader(snapshot);
    const combined = patchText ? `${header}\n\n${patchText}` : header;
    const wrapped = wrapFencedBlock("diff", combined, truncated);
    return { status: "resolved", reference, ...wrapped };
  }

  const body = patchText || formatGitStatusHeader(snapshot);
  const wrapped = wrapFencedBlock("diff", body, truncated);
  return { status: "resolved", reference, ...wrapped };
}
