/**
 * Pure domain projection for inline `::code-comment{...}` assistant review cards.
 * Strips directives from visible Markdown prose and resolves safe workspace-relative file paths.
 */

import {
  CODE_COMMENT_DIRECTIVE_NAME,
  extractAssistantDirectives,
  findDirectivePrefixStart,
  findMarkdownCodeRanges,
  findUnclosedDirectiveStart,
  overlapsAssistantTextRanges,
} from "./directiveParser";

export type CodeCommentPriority = 0 | 1 | 2 | 3;

interface ParsedCodeComment {
  title: string;
  body: string;
  file: string;
  startLine?: number;
  endLine?: number;
  priority?: CodeCommentPriority;
  sourceStart: number;
  sourceEnd: number;
}

export interface CodeReviewCommentTarget {
  id: string;
  relativePath: string;
  title: string;
  body: string;
  startLine?: number;
  endLine?: number;
  priority?: CodeCommentPriority;
}

interface CodeCommentProjection {
  comments: ParsedCodeComment[];
  visibleText: string;
}

export const MAX_COMMENT_CARDS = 50;

// Parses a strictly positive 1-based line number token.
function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return parsed > 0 ? parsed : undefined;
}

// Parses an optional severity priority token in the range 0..3.
function parsePriority(
  raw: string | undefined,
): CodeCommentPriority | undefined {
  if (!raw || !/^[0-3]$/.test(raw)) return undefined;
  return Number.parseInt(raw, 10) as CodeCommentPriority;
}

// Extracts valid code-comment directives outside Markdown code spans.
export function extractAssistantCodeComments(
  content: string,
): ParsedCodeComment[] {
  const directives = extractAssistantDirectives(
    content,
    CODE_COMMENT_DIRECTIVE_NAME,
  );
  if (directives.length === 0) return [];
  const protectedRanges = findMarkdownCodeRanges(content);
  return directives.flatMap((directive) => {
    if (
      !directive.parameters ||
      overlapsAssistantTextRanges(
        directive.start,
        directive.start + 1,
        protectedRanges,
      )
    ) {
      return [];
    }
    const title = directive.parameters.title?.trim();
    const body = directive.parameters.body?.trim();
    const file = directive.parameters.file?.trim();
    if (!title || !body || !file) return [];
    const startLine = parsePositiveInt(directive.parameters.start);
    const parsedEnd = parsePositiveInt(directive.parameters.end);
    const hasValidRange =
      startLine !== undefined &&
      (parsedEnd === undefined || parsedEnd >= startLine);
    const priority = parsePriority(directive.parameters.priority);
    return [
      {
        title,
        body,
        file,
        sourceStart: directive.start,
        sourceEnd: directive.end,
        ...(hasValidRange
          ? { startLine, endLine: parsedEnd ?? startLine }
          : {}),
        ...(priority !== undefined ? { priority } : {}),
      },
    ];
  });
}

// Strips completed (and streaming trailing partial) `::code-comment{...}` directives from prose.
export function projectAssistantCodeComments(
  content: string,
  options: { streaming: boolean },
): CodeCommentProjection {
  if (!content.includes(CODE_COMMENT_DIRECTIVE_NAME) && !options.streaming) {
    return { comments: [], visibleText: content };
  }
  const comments = extractAssistantCodeComments(content);
  const replacements = comments.map((comment) => {
    const lineStart = content.lastIndexOf("\n", comment.sourceStart - 1) + 1;
    const nextNl = content.indexOf("\n", comment.sourceEnd);
    const lineEnd = nextNl < 0 ? content.length : nextNl;
    const prefix = content.slice(lineStart, comment.sourceStart);
    const suffix = content.slice(comment.sourceEnd, lineEnd);
    if (!prefix.trim() && !suffix.trim()) {
      return {
        start: lineStart,
        end: nextNl < 0 ? lineEnd : nextNl + 1,
        replacement: "",
      };
    }
    return {
      start: comment.sourceStart,
      end: comment.sourceEnd,
      replacement: " ",
    };
  });

  if (options.streaming && content.includes(":")) {
    const protectedRanges = findMarkdownCodeRanges(content);
    const unclosed = findUnclosedDirectiveStart(
      content,
      CODE_COMMENT_DIRECTIVE_NAME,
      protectedRanges,
    );
    if (unclosed !== null) {
      replacements.push({
        start: unclosed,
        end: content.length,
        replacement: "",
      });
    } else {
      const partial = findDirectivePrefixStart(
        content,
        CODE_COMMENT_DIRECTIVE_NAME,
        protectedRanges,
      );
      if (partial !== null) {
        replacements.push({
          start: partial,
          end: content.length,
          replacement: "",
        });
      }
    }
  }

  let visibleText = content;
  for (const rep of replacements.sort((a, b) => b.start - a.start)) {
    visibleText =
      visibleText.slice(0, rep.start) +
      rep.replacement +
      visibleText.slice(rep.end);
  }
  return { comments, visibleText };
}

// Normalizes path separators and trims trailing slashes.
function normalizePath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/\/+$/, "");
}

// Returns true when `raw` looks like a Windows drive or UNC path.
function isWindowsPath(raw: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("\\\\");
}

// Resolves a raw directive `file` field into a safe workspace-relative path, rejecting traversal.
export function resolveWorkspaceRelativeCommentPath(
  executionPath: string | null,
  rawFile: string,
): string | null {
  const trimmed = rawFile.trim();
  if (!trimmed) return null;
  const normalizedFile = normalizePath(trimmed);
  const absolute = isWindowsPath(trimmed) || normalizedFile.startsWith("/");

  let relative: string;
  if (absolute) {
    if (!executionPath) return null;
    const normalizedRoot = normalizePath(executionPath);
    const windows = isWindowsPath(executionPath) || isWindowsPath(trimmed);
    const left = windows ? normalizedFile.toLowerCase() : normalizedFile;
    const right = windows ? normalizedRoot.toLowerCase() : normalizedRoot;
    if (!left.startsWith(`${right}/`)) return null;
    relative = normalizedFile.slice(normalizedRoot.length + 1);
  } else {
    relative = normalizedFile.replace(/^\.\//, "");
  }

  if (!relative || relative.startsWith("/")) return null;
  const segments = relative.split("/");
  if (segments.some((seg) => seg === ".." || seg.length === 0)) return null;
  return segments.join("/");
}

// Removes a redundant leading `[P#]` tag from a comment title when rendered beside a priority pill.
export function stripCodeCommentPriorityPrefix(
  title: string,
  priority?: CodeCommentPriority,
): string {
  if (priority === undefined) return title;
  const prefix = `[P${priority}]`;
  return title.startsWith(prefix)
    ? title.slice(prefix.length).trimStart()
    : title;
}

// Builds deduplicated review comment cards from one or more assistant text blocks.
export function buildCodeReviewCommentTargets(
  texts: readonly string[],
  executionPath: string | null,
  limit = MAX_COMMENT_CARDS,
): CodeReviewCommentTarget[] {
  const seen = new Set<string>();
  const cards: CodeReviewCommentTarget[] = [];
  for (const text of texts) {
    for (const comment of extractAssistantCodeComments(text)) {
      const relativePath = resolveWorkspaceRelativeCommentPath(
        executionPath,
        comment.file,
      );
      if (!relativePath) continue;
      const title = stripCodeCommentPriorityPrefix(
        comment.title,
        comment.priority,
      );
      const dedupeKey = `${relativePath}:${comment.startLine ?? 0}:${comment.endLine ?? 0}:${title}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      cards.push({
        id: `code-comment:${cards.length}:${dedupeKey}`,
        relativePath,
        title,
        body: comment.body,
        ...(comment.startLine !== undefined
          ? { startLine: comment.startLine }
          : {}),
        ...(comment.endLine !== undefined ? { endLine: comment.endLine } : {}),
        ...(comment.priority !== undefined
          ? { priority: comment.priority }
          : {}),
      });
      if (cards.length >= limit) return cards;
    }
  }
  return cards;
}
