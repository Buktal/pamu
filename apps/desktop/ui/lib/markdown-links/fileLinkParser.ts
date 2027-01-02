/**
 * Pure parsers and low-false-positive heuristics for workspace-bounded Markdown file/folder links,
 * inline-code file paths, line/column anchors, code-fence file titles, and heading anchor slugs.
 */
import { hasAsciiControlCharacter } from "@/lib/externalUrl";

export interface ParsedFileLinkPosition {
  pathPart: string;
  line?: number;
  endLine?: number;
  column?: number;
}

export interface WorkspaceMarkdownTarget {
  /** Safe POSIX workspace-relative path (`""` represents the workspace root directory). */
  relativePath: string;
  /** Trailing basename used for icons and labels. */
  basename: string;
  /** True when the authored link explicitly ends with `/` or `\`. */
  explicitDirectory: boolean;
  line?: number;
  endLine?: number;
  column?: number;
}

const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;
const SLASH_WINDOWS_DRIVE_PATTERN = /^\/[a-zA-Z]:[\\/]/;
const UNC_PATH_PATTERN = /^(?:\\\\|\/\/)[^/\\]+[\\/][^/\\]+/;
const SCHEME_PREFIX_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const HASH_POSITION_PATTERN =
  /^(?<path>.+?)#L(?<line>\d+)(?:C(?<col>\d+))?(?:-L?(?<endLine>\d+)(?:C\d+)?)?$/i;
const COLON_RANGE_PATTERN = /^(?<path>.+?):(?<line>\d+)-(?<endLine>\d+)$/;
const COLON_LINE_COL_PATTERN = /^(?<path>.+?):(?<line>\d+):(?<col>\d+)$/;
const COLON_LINE_PATTERN = /^(?<path>.+?):(?<line>\d+)$/;
const VERSION_SUFFIX_PATTERN = /\d\.\d[^./\\]*$/;
const FILE_EXTENSION_PATTERN = /\.[A-Za-z0-9_-]+$/;
const DOTFILE_NAME_PATTERN = /^\.[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NUMERIC_DOTTED_PATTERN = /^\d+(?:\.\d+)+$/;
const ELIDED_SEGMENT_PATTERN = /(?:^|[/\\])(?:\.{3,}|…)(?:[/\\]|$)/;
const SHELL_VAR_PREFIX_PATTERN =
  /^\$(?:\{[A-Za-z0-9_]+\}|[A-Za-z0-9_]+)(?:[/\\]|$)/;
const KNOWN_BARE_FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "rs",
  "toml",
  "yaml",
  "yml",
  "md",
  "mdx",
  "css",
  "scss",
  "html",
  "vue",
  "svelte",
  "py",
  "go",
  "java",
  "kt",
  "kts",
  "swift",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "rb",
  "php",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "sql",
  "graphql",
  "proto",
  "xml",
  "ini",
  "cfg",
  "conf",
  "env",
  "lock",
  "gradle",
  "cmake",
  "zig",
  "lua",
  "dart",
  "ex",
  "exs",
]);
const FENCE_ATTR_TITLE_PATTERN =
  /(?:^|\s)(?:title|file|filename|path)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"']+))/i;
const FENCE_ATTR_ONLY_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_-]*=/;
const FENCE_LINE_HL_PATTERN = /^\{[0-9,\s-]+\}$/;

const EXTENSIONLESS_FILE_NAMES = new Set([
  "Makefile",
  "makefile",
  "GNUmakefile",
  "Dockerfile",
  "Containerfile",
  "Justfile",
  "justfile",
  "Rakefile",
  "Gemfile",
  "Procfile",
  "Brewfile",
  "Caddyfile",
  "Vagrantfile",
  "Jenkinsfile",
  "Podfile",
  "LICENSE",
  "LICENCE",
  "COPYING",
  "NOTICE",
  "AUTHORS",
  "CONTRIBUTORS",
  "CHANGELOG",
  "README",
  "CODEOWNERS",
  "BUILD",
  "WORKSPACE",
  "Cargo.lock",
]);

const GENERIC_HOSTNAME_TLDS = new Set([
  "com",
  "net",
  "org",
  "io",
  "dev",
  "app",
  "ai",
  "co",
  "edu",
  "gov",
  "mil",
  "info",
  "biz",
  "xyz",
  "me",
  "tv",
  "gg",
  "chat",
  "cloud",
  "site",
  "online",
  "tech",
  "store",
  "link",
  "local",
  "test",
]);

const FENCE_IGNORED_TOKENS = new Set([
  "linenos",
  "showLineNumbers",
  "wrap",
  "nowrap",
  "copy",
  "nocopy",
  "diff",
]);

// Parses a strictly positive 1-based integer token.
function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

// Safely decodes URI percent-encoding without throwing on literal `%` filenames.
function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

// Strips one pair of matching surrounding quotes around a raw path token.
function stripBalancedQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (
      (first === '"' && last === '"') ||
      (first === "'" && last === "'") ||
      (first === "“" && last === "”") ||
      (first === "‘" && last === "’")
    ) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

// Decodes `file://` URIs into filesystem path strings while leaving regular paths intact.
function unwrapFileUri(raw: string): string {
  if (!/^file:\/\//i.test(raw)) return raw;
  const withoutScheme = raw.slice("file://".length);
  const hashIdx = withoutScheme.indexOf("#");
  const pathSection =
    hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme;
  const hashSection = hashIdx >= 0 ? withoutScheme.slice(hashIdx) : "";
  if (pathSection.toLowerCase().startsWith("localhost/")) {
    const rest = safeDecodeUri(pathSection.slice("localhost".length));
    return `${rest}${hashSection}`;
  }
  if (/^\/[a-zA-Z]:[\\/]/.test(pathSection)) {
    return `${safeDecodeUri(pathSection.slice(1))}${hashSection}`;
  }
  if (pathSection.startsWith("/")) {
    return `${safeDecodeUri(pathSection)}${hashSection}`;
  }
  return `//${safeDecodeUri(pathSection)}${hashSection}`;
}

// Splits `#L10-L20`, `:10:5`, `:10-20`, or `:10` location suffixes without misparsing Windows drive colons.
export function parseFileLinkPosition(raw: string): ParsedFileLinkPosition {
  const trimmed = raw.trim();
  const hashMatch = HASH_POSITION_PATTERN.exec(trimmed);
  if (hashMatch?.groups?.path) {
    const line = parsePositiveInt(hashMatch.groups.line);
    const endLine = parsePositiveInt(hashMatch.groups.endLine);
    const column = parsePositiveInt(hashMatch.groups.col);
    return {
      pathPart: hashMatch.groups.path,
      ...(line !== undefined ? { line } : {}),
      ...(endLine !== undefined && line !== undefined && endLine >= line
        ? { endLine }
        : {}),
      ...(column !== undefined ? { column } : {}),
    };
  }
  const rangeMatch = COLON_RANGE_PATTERN.exec(trimmed);
  if (rangeMatch?.groups?.path && rangeMatch.groups.path.length > 1) {
    const line = parsePositiveInt(rangeMatch.groups.line);
    const endLine = parsePositiveInt(rangeMatch.groups.endLine);
    if (line !== undefined && endLine !== undefined && endLine >= line) {
      return { pathPart: rangeMatch.groups.path, line, endLine };
    }
  }
  const lineColMatch = COLON_LINE_COL_PATTERN.exec(trimmed);
  if (lineColMatch?.groups?.path && lineColMatch.groups.path.length > 1) {
    const line = parsePositiveInt(lineColMatch.groups.line);
    const column = parsePositiveInt(lineColMatch.groups.col);
    if (line !== undefined) {
      return {
        pathPart: lineColMatch.groups.path,
        line,
        ...(column !== undefined ? { column } : {}),
      };
    }
  }
  const lineMatch = COLON_LINE_PATTERN.exec(trimmed);
  if (lineMatch?.groups?.path && lineMatch.groups.path.length > 1) {
    const line = parsePositiveInt(lineMatch.groups.line);
    if (line !== undefined) {
      return { pathPart: lineMatch.groups.path, line };
    }
  }
  return { pathPart: trimmed };
}

// Reports whether a raw URL/href may represent a local workspace file or directory destination.
export function isCandidateMarkdownFileTarget(
  rawUrl: string | undefined,
): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = stripBalancedQuotes(rawUrl);
  if (!trimmed || hasAsciiControlCharacter(trimmed)) return false;
  if (trimmed.startsWith("#")) return false;
  if (/^file:\/\//i.test(trimmed)) return true;
  if (SLASH_WINDOWS_DRIVE_PATTERN.test(trimmed)) return true;
  if (WINDOWS_DRIVE_PATTERN.test(trimmed)) return true;
  if (UNC_PATH_PATTERN.test(trimmed)) return true;
  if (trimmed.startsWith("//")) return false;

  const schemeMatch = SCHEME_PREFIX_PATTERN.exec(trimmed);
  if (schemeMatch?.[1]) {
    const scheme = schemeMatch[1].toLowerCase();
    // Permit `README.md:12` or `file.ts:1:2` while blocking `javascript:`, `vbscript:`, `data:`, etc.
    const rest = trimmed.slice(scheme.length + 1);
    const looksLikeLineRef =
      /^\d+(?:[:-]\d+)?$/.test(rest) && scheme.includes(".");
    if (!looksLikeLineRef) {
      return false;
    }
  }
  return true;
}

// Mirrors `core/runtime/src/workspace_files/validate.rs::is_git_metadata_name` to block NTFS aliases.
function isGitMetadataSegment(part: string): boolean {
  const base = part.split(":")[0] ?? part;
  const cleaned = base.replace(/[. ]+$/, "").toLowerCase();
  return cleaned === ".git" || cleaned === "git~1";
}

// Normalizes POSIX segments, resolving `.` and `..`, permitting nested `.git/<file>` read-only access
// while rejecting bare `.git` directories, `.git/` directory targets, and obfuscated NTFS aliases.
function normalizeRelativeSegments(
  rawPath: string,
  explicitDirectory: boolean,
): string[] | null {
  const segments: string[] = [];
  for (const part of rawPath.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    if (isGitMetadataSegment(part) && part.toLowerCase() !== ".git") {
      return null;
    }
    segments.push(part);
  }
  const hasExactGit = segments.some((part) => part.toLowerCase() === ".git");
  if (hasExactGit) {
    if (explicitDirectory) return null;
    if (segments.length === 1 && segments[0]?.toLowerCase() === ".git") {
      return null;
    }
  }
  return segments;
}

// Checks whether a segment resembles a hostname (`localhost`, IPv4, or `example.com`, with optional `:port`).
function looksLikeHostname(segment: string): boolean {
  const withoutPort = segment.replace(/:\d+$/, "");
  const lowered = withoutPort.toLowerCase();
  if (lowered === "localhost") return true;
  if (NUMERIC_DOTTED_PATTERN.test(lowered)) return true;
  if (lowered.startsWith(".")) return false;
  const labels = lowered.split(".");
  if (labels.length < 2) return false;
  const last = labels[labels.length - 1] ?? "";
  return GENERIC_HOSTNAME_TLDS.has(last);
}

// Resolves a raw Markdown href against the active execution root, rejecting out-of-workspace targets.
export function resolveWorkspaceMarkdownTarget(
  rawHref: string | undefined,
  executionPath: string | null | undefined,
  baseDir?: string | null,
): WorkspaceMarkdownTarget | null {
  if (!executionPath || !isCandidateMarkdownFileTarget(rawHref)) return null;
  const cleaned = unwrapFileUri(stripBalancedQuotes(rawHref ?? ""));
  const withDriveNormalized = SLASH_WINDOWS_DRIVE_PATTERN.test(cleaned)
    ? cleaned.slice(1)
    : cleaned;
  const decoded = /^file:\/\//i.test(rawHref ?? "")
    ? withDriveNormalized
    : safeDecodeUri(withDriveNormalized);
  const { pathPart, line, endLine, column } = parseFileLinkPosition(decoded);
  const explicitDirectory = /[/\\]$/.test(pathPart);
  const posixPath = pathPart.replace(/\\/g, "/").replace(/^\/\/\?\//, "");
  const posixRoot = executionPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/\/\?\//, "")
    .replace(/\/+$/, "");
  if (!posixRoot) return null;

  const isWinAbs = WINDOWS_DRIVE_PATTERN.test(posixPath);
  const isUncAbs = UNC_PATH_PATTERN.test(posixPath);
  const isPosixAbs = posixPath.startsWith("/");

  let relativeCandidate: string;
  if (isWinAbs || isUncAbs || isPosixAbs) {
    const compareWindows =
      isWinAbs || isUncAbs || WINDOWS_DRIVE_PATTERN.test(posixRoot);
    const left = compareWindows ? posixPath.toLowerCase() : posixPath;
    const right = compareWindows ? posixRoot.toLowerCase() : posixRoot;
    const strippedLeft = left.replace(/\/+$/, "");
    if (strippedLeft === right) {
      relativeCandidate = "";
    } else if (strippedLeft.startsWith(`${right}/`)) {
      relativeCandidate = posixPath
        .replace(/\/+$/, "")
        .slice(posixRoot.length + 1);
    } else {
      return null;
    }
  } else {
    const cleanBase =
      baseDir
        ?.trim()
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "") ?? "";
    relativeCandidate = cleanBase ? `${cleanBase}/${posixPath}` : posixPath;
  }

  const segments = normalizeRelativeSegments(
    relativeCandidate,
    explicitDirectory,
  );
  if (!segments) return null;
  const relativePath = segments.join("/");
  if (!relativePath && !explicitDirectory) return null;
  const basename =
    segments[segments.length - 1] ?? posixRoot.split("/").pop() ?? relativePath;

  return {
    relativePath,
    basename,
    explicitDirectory,
    ...(line !== undefined ? { line } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(column !== undefined ? { column } : {}),
  };
}

// Checks whether a leaf name looks like a real source file or known extensionless filename.
function isFileLikeBasename(basename: string): boolean {
  return (
    FILE_EXTENSION_PATTERN.test(basename) ||
    DOTFILE_NAME_PATTERN.test(basename) ||
    EXTENSIONLESS_FILE_NAMES.has(basename)
  );
}

// Reports whether a bare `name:line` basename uses a recognized source/config extension or special filename.
function hasKnownSourceExtension(basename: string): boolean {
  if (
    EXTENSIONLESS_FILE_NAMES.has(basename) ||
    DOTFILE_NAME_PATTERN.test(basename)
  ) {
    return true;
  }
  const dotIdx = basename.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === basename.length - 1) return false;
  return KNOWN_BARE_FILE_EXTENSIONS.has(
    basename.slice(dotIdx + 1).toLowerCase(),
  );
}

// Reports whether an authored code-fence title looks like a concrete file path rather than prose.
export function isLikelyAuthoredFileTitle(title: string): boolean {
  const trimmed = title.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  const { pathPart } = parseFileLinkPosition(trimmed);
  if (!pathPart || /[/\\]$/.test(pathPart)) return false;
  const basename = pathPart.replace(/\\/g, "/").split("/").pop() ?? "";
  return Boolean(basename && isFileLikeBasename(basename));
}

// Detects high-confidence workspace file paths inside inline code backticks with low false positives.
export function resolveInlineCodeFileTarget(
  codeText: string,
  executionPath: string | null | undefined,
  baseDir?: string | null,
): WorkspaceMarkdownTarget | null {
  if (!executionPath) return null;
  const trimmed = codeText.trim();
  if (
    !trimmed ||
    trimmed.length > 260 ||
    /\s/.test(trimmed) ||
    hasAsciiControlCharacter(trimmed) ||
    /[\n\r`<>|;*]/.test(trimmed) ||
    trimmed.includes("&&") ||
    trimmed.includes("||") ||
    trimmed.includes("://") ||
    SHELL_VAR_PREFIX_PATTERN.test(trimmed) ||
    ELIDED_SEGMENT_PATTERN.test(trimmed)
  ) {
    return null;
  }

  const isAbs =
    WINDOWS_DRIVE_PATTERN.test(trimmed) ||
    UNC_PATH_PATTERN.test(trimmed) ||
    trimmed.startsWith("/");
  const { pathPart, line } = parseFileLinkPosition(trimmed);
  if (/[#?]/.test(pathPart) || /[/\\]$/.test(pathPart)) return null;

  const hasSeparator = pathPart.includes("/") || pathPart.includes("\\");
  if (!hasSeparator && line === undefined) return null;

  const normalized = pathPart.replace(/\\/g, "/");
  const firstSegment = normalized.split("/")[0] ?? normalized;
  if (
    !isAbs &&
    (firstSegment.includes(":") || looksLikeHostname(firstSegment))
  ) {
    return null;
  }

  const segments = normalized.split("/").filter(Boolean);
  const basename = segments[segments.length - 1] ?? "";
  const isNestedGitFile =
    segments.length >= 2 && segments[0]?.toLowerCase() === ".git";
  if (!basename || (!isAbs && VERSION_SUFFIX_PATTERN.test(basename)))
    return null;
  if (!isAbs) {
    if (!hasSeparator && !hasKnownSourceExtension(basename)) return null;
    if (hasSeparator && !isNestedGitFile && !isFileLikeBasename(basename))
      return null;
  }

  const target = resolveWorkspaceMarkdownTarget(
    trimmed,
    executionPath,
    baseDir,
  );
  if (!target?.relativePath) return null;
  return target;
}

// Extracts an authored filename or title from a Markdown code-fence info string (`title="..."` or path token).
export function parseCodeFenceTitle(
  meta: string | undefined | null,
): string | null {
  if (!meta) return null;
  const trimmed = meta.trim();
  if (!trimmed) return null;
  const attrMatch = FENCE_ATTR_TITLE_PATTERN.exec(trimmed);
  const attrValue = attrMatch?.[1] ?? attrMatch?.[2] ?? attrMatch?.[3];
  if (attrValue?.trim()) {
    return attrValue.trim();
  }
  const tokens = trimmed.split(/\s+/);
  for (const token of tokens) {
    if (
      !token ||
      FENCE_LINE_HL_PATTERN.test(token) ||
      FENCE_ATTR_ONLY_PATTERN.test(token) ||
      FENCE_IGNORED_TOKENS.has(token)
    ) {
      continue;
    }
    if (
      token.includes("/") ||
      token.includes("\\") ||
      FILE_EXTENSION_PATTERN.test(token)
    ) {
      return stripBalancedQuotes(token);
    }
  }
  return null;
}

// Produces a deterministic lowercase heading slug preserving CJK characters for in-message `#slug` scrolling.
export function slugifyMarkdownHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}
