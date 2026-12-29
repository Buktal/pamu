/**
 * Pure extractor identifying deliverable workspace files and local dev-server URLs from settled
 * assistant Markdown replies. Filters out fenced code examples, traversal paths, and non-local
 * domains (`localhost.example.com`) while staying CJK-punctuation safe and strictly bounded.
 */
import { extractPathBasename } from "@/lib/executionRoot";
import {
  resolveInlineCodeFileTarget,
  resolveWorkspaceMarkdownTarget,
} from "@/lib/markdown-links";

export const MAX_PREVIEW_CARD_CANDIDATES = 15;
export const MAX_VISIBLE_PREVIEW_CARDS = 8;

export type PreviewCardKind =
  | "html"
  | "localhost"
  | "pdf"
  | "docx"
  | "xlsx"
  | "pptx"
  | "markdown"
  | "video"
  | "audio";

export type PreviewCardCandidate =
  | {
      kind: "localhost";
      key: string;
      url: string;
      title: string;
      label: string | null;
    }
  | {
      kind: Exclude<PreviewCardKind, "localhost">;
      key: string;
      relativePath: string;
      title: string;
      label: string | null;
    };

const EXTENSION_KIND_MAP: Readonly<
  Record<string, Exclude<PreviewCardKind, "localhost">>
> = {
  html: "html",
  htm: "html",
  pdf: "pdf",
  docx: "docx",
  xlsx: "xlsx",
  xls: "xlsx",
  pptx: "pptx",
  md: "markdown",
  markdown: "markdown",
  mp4: "video",
  webm: "video",
  mov: "video",
  mp3: "audio",
  wav: "audio",
  m4a: "audio",
  ogg: "audio",
  flac: "audio",
};

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const MARKDOWN_LINK_RE = /\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const INLINE_CODE_RE = /`([^`\n]{2,260})`/g;
const LOCALHOST_URL_RE =
  /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:[/?#][^\s<>()[\]{}"'`，。！？；：、（）【】《》]*)?/gi;
const URL_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const LINE_SUFFIX_RE = /:\d+(?:-\d+)?$/;
const TRAILING_PUNCT_RE = /[.,;:!?，。！？；：、)）】》"']+$/;
const INVALID_PATH_CHAR_RE = /[*?"<>|]/;

// Classifies a file path by deliverable extension, or returns null for non-deliverable files.
export function classifyPreviewCardFileKind(
  rawPath: string,
): Exclude<PreviewCardKind, "localhost"> | null {
  const leaf = extractPathBasename(rawPath).toLowerCase();
  const dotIndex = leaf.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === leaf.length - 1) return null;
  const ext = leaf.slice(dotIndex + 1);
  return EXTENSION_KIND_MAP[ext] ?? null;
}

// Normalizes a candidate relative file path and rejects traversal, URLs, or absolute roots.
function normalizeRelativeCandidatePath(raw: string): string | null {
  let cleaned = raw.trim().replace(/\\/g, "/");
  cleaned = cleaned.replace(/^<|>$/g, "").replace(TRAILING_PUNCT_RE, "");
  if (!cleaned || URL_SCHEME_RE.test(cleaned)) return null;
  cleaned = cleaned.split("#")[0]?.split("?")[0] ?? "";
  cleaned = cleaned.replace(LINE_SUFFIX_RE, "");
  if (!cleaned) return null;
  if (/^[a-zA-Z]:\//.test(cleaned) || cleaned.startsWith("/")) return null;
  cleaned = cleaned.replace(/^\.\//, "");
  if (INVALID_PATH_CHAR_RE.test(cleaned)) return null;
  const segments = cleaned.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return null;
  return segments.join("/");
}

// Validates that a matched localhost URL truly terminates the host (rejects `localhost.example.com`).
function normalizeLocalhostUrl(rawUrl: string): string | null {
  const cleaned = rawUrl.trim().replace(TRAILING_PUNCT_RE, "");
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

// Resolves a bare filename uniquely against the turn's changed file paths when possible.
function resolveBarePathFromChanges(
  relativePath: string,
  changedPaths: readonly string[],
): string {
  if (relativePath.includes("/") || changedPaths.length === 0) {
    return relativePath;
  }
  const target = relativePath.toLowerCase();
  const matches = changedPaths.filter((entry) => {
    const normalized = entry.replace(/\\/g, "/").toLowerCase();
    return normalized === target || normalized.endsWith(`/${target}`);
  });
  if (matches.length === 1 && matches[0]) {
    return matches[0].replace(/\\/g, "/");
  }
  return relativePath;
}

// Resolves a candidate file link or inline-code token against `executionPath` when available.
function resolveCandidateRelativePath(
  rawPath: string,
  executionPath: string | null | undefined,
  fromInlineCode: boolean,
): string | null {
  if (executionPath?.trim()) {
    const resolved = fromInlineCode
      ? resolveInlineCodeFileTarget(rawPath, executionPath)
      : resolveWorkspaceMarkdownTarget(rawPath, executionPath);
    if (resolved?.relativePath && !resolved.explicitDirectory) {
      return resolved.relativePath.replace(/\\/g, "/");
    }
  }
  return normalizeRelativeCandidatePath(rawPath);
}

// Extracts bounded deliverable file and localhost URL candidates from settled assistant Markdown.
export function extractPreviewCardCandidates(
  markdown: string,
  changedPaths: readonly string[] = [],
  executionPath?: string | null,
): PreviewCardCandidate[] {
  if (!markdown.trim()) return [];
  const stripped = markdown.replace(FENCED_CODE_BLOCK_RE, " ");
  const seen = new Set<string>();
  const results: PreviewCardCandidate[] = [];

  const pushCandidate = (candidate: PreviewCardCandidate): boolean => {
    if (seen.has(candidate.key)) return false;
    seen.add(candidate.key);
    results.push(candidate);
    return results.length >= MAX_PREVIEW_CARD_CANDIDATES;
  };

  const pushFile = (
    rawPath: string,
    label: string | null,
    fromInlineCode: boolean,
  ): boolean => {
    const normalized = resolveCandidateRelativePath(
      rawPath,
      executionPath,
      fromInlineCode,
    );
    if (!normalized) return false;
    const resolved = resolveBarePathFromChanges(normalized, changedPaths);
    const kind = classifyPreviewCardFileKind(resolved);
    if (!kind) return false;
    return pushCandidate({
      kind,
      key: `file:${resolved.toLowerCase()}`,
      relativePath: resolved,
      title: extractPathBasename(resolved),
      label: label?.trim() || null,
    });
  };

  const pushLocalhost = (rawUrl: string, label: string | null): boolean => {
    const normalized = normalizeLocalhostUrl(rawUrl);
    if (!normalized) return false;
    let displayTitle = normalized;
    try {
      const parsed = new URL(normalized);
      displayTitle =
        parsed.pathname && parsed.pathname !== "/"
          ? `${parsed.host}${parsed.pathname}`
          : parsed.host;
    } catch {
      // Retain full URL string if parsing throws unexpectedly.
    }
    return pushCandidate({
      kind: "localhost",
      key: `url:${normalized}`,
      url: normalized,
      title: label?.trim() || displayTitle,
      label: label?.trim() || null,
    });
  };

  for (const match of stripped.matchAll(MARKDOWN_LINK_RE)) {
    const label = match[1] ?? "";
    const dest = match[2] ?? "";
    if (/^https?:\/\//i.test(dest)) {
      if (pushLocalhost(dest, label)) return results;
    } else if (pushFile(dest, label, false)) {
      return results;
    }
  }

  for (const match of stripped.matchAll(INLINE_CODE_RE)) {
    const token = match[1] ?? "";
    if (/^https?:\/\//i.test(token)) {
      if (pushLocalhost(token, null)) return results;
    } else if (!/\s/.test(token.trim()) && pushFile(token, null, true)) {
      return results;
    }
  }

  for (const match of stripped.matchAll(LOCALHOST_URL_RE)) {
    const start = match.index ?? 0;
    const matchedText = match[0] ?? "";
    const tail = stripped.slice(start + matchedText.length);
    // Reject host continuations (`localhost.example.com`) while keeping sentence-ending `localhost:3000.`.
    if (
      /^[a-z0-9-]/i.test(tail) ||
      (/^https?:\/\/localhost$/i.test(matchedText) &&
        /^\.[a-z0-9-]/i.test(tail))
    ) {
      continue;
    }
    if (pushLocalhost(matchedText, null)) return results;
  }

  return results;
}

// Builds a deterministic cache signature for a workspace root and candidate list.
export function buildPreviewCardSignature(
  candidates: readonly PreviewCardCandidate[],
): string {
  return candidates.map((candidate) => candidate.key).join("|");
}
