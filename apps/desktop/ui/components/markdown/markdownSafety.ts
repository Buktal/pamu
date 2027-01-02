/**
 * Markdown image source classification, code-fence newline trimming, raw-HTML mdast neutralization,
 * and re-exports of the shared external URL allowlist validator.
 */
import { isTauriBundleHost } from "@/lib/browser-preview";
import { hasAsciiControlCharacter } from "@/lib/externalUrl";
import { isCandidateMarkdownFileTarget } from "@/lib/markdown-links";

export { classifyExternalUrl } from "@/lib/externalUrl";

export type ClassifiedMarkdownImage =
  | {
      kind: "external-https";
      url: string;
      hostLabel: string;
    }
  | {
      kind: "external";
      url: string;
      hostLabel: string;
    }
  | {
      kind: "inline-safe";
      url: string;
    }
  | {
      kind: "workspace-local";
      rawPath: string;
    }
  | {
      kind: "blocked";
      raw: string;
    };

export interface MdastLikeNode {
  type: string;
  value?: string;
  children?: MdastLikeNode[];
}

export interface HastLikeNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastLikeNode[];
}

const SAFE_DATA_IMAGE_PREFIX =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i;
const WORKSPACE_IMAGE_EXT_PATTERN =
  /\.(?:png|jpe?g|gif|webp|bmp|ico|svg)(?:[?#].*)?$/i;

const DETAILS_OPEN_TAG_RE =
  /^<details(?:\s+(open)(?:\s*=\s*(?:""|''|"open"|'open'|open))?)?\s*>$/i;
const DETAILS_CLOSE_TAG_RE = /^<\/details\s*>$/i;
const SUMMARY_OPEN_TAG_RE = /^<summary\s*>$/i;
const SUMMARY_CLOSE_TAG_RE = /^<\/summary\s*>$/i;
const BR_TAG_RE = /^<br\s*\/?>$/i;
const KBD_OPEN_TAG_RE = /^<kbd\s*>$/i;
const KBD_CLOSE_TAG_RE = /^<\/kbd\s*>$/i;

const FORBIDDEN_RAW_HAST_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "style",
  "form",
  "meta",
  "link",
  "base",
]);

interface SafeHtmlNestingState {
  detailsDepth: number;
  summaryDepth: number;
  kbdDepth: number;
}

// Classifies Markdown image URLs: https images render inline with no-referrer/lazy, http stays a card, and local paths stay bounded.
export function classifyMarkdownImageSource(
  rawSrc: string | undefined,
): ClassifiedMarkdownImage {
  const raw = typeof rawSrc === "string" ? rawSrc : "";
  const trimmed = raw.trim();
  if (trimmed.length === 0 || hasAsciiControlCharacter(trimmed)) {
    return { kind: "blocked", raw };
  }

  if (SAFE_DATA_IMAGE_PREFIX.test(trimmed)) {
    return { kind: "inline-safe", url: trimmed };
  }

  let parsed: URL | null = null;
  try {
    parsed = new URL(trimmed);
  } catch {
    parsed = null;
  }

  if (parsed) {
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      if (!parsed.host || isTauriBundleHost(parsed.hostname)) {
        return { kind: "blocked", raw };
      }
      return {
        kind: parsed.protocol === "https:" ? "external-https" : "external",
        url: parsed.toString(),
        hostLabel: parsed.host,
      };
    }

    if (parsed.protocol === "blob:") {
      return { kind: "inline-safe", url: parsed.toString() };
    }

    if (
      parsed.protocol === "file:" &&
      WORKSPACE_IMAGE_EXT_PATTERN.test(trimmed)
    ) {
      return { kind: "workspace-local", rawPath: trimmed };
    }

    if (
      /^[a-zA-Z]:$/.test(parsed.protocol) &&
      WORKSPACE_IMAGE_EXT_PATTERN.test(trimmed)
    ) {
      return { kind: "workspace-local", rawPath: trimmed };
    }

    return { kind: "blocked", raw };
  }

  if (
    isCandidateMarkdownFileTarget(trimmed) &&
    WORKSPACE_IMAGE_EXT_PATTERN.test(trimmed)
  ) {
    return { kind: "workspace-local", rawPath: trimmed };
  }

  return { kind: "blocked", raw };
}

// Strips at most one trailing LF or CRLF newline added by Markdown code-fence AST nodes.
export function trimTrailingSingleNewline(code: string): string {
  if (code.endsWith("\r\n")) {
    return code.slice(0, -2);
  }
  if (code.endsWith("\n")) {
    return code.slice(0, -1);
  }
  return code;
}

// Matches one exact safe whitelisted HTML tag token, updating nesting counters and returning canonical markup.
function matchSafeWhitelistedTag(
  tagToken: string,
  state: SafeHtmlNestingState,
): string | null {
  if (BR_TAG_RE.test(tagToken)) {
    return "<br />";
  }
  const detailsOpen = DETAILS_OPEN_TAG_RE.exec(tagToken);
  if (detailsOpen) {
    state.detailsDepth += 1;
    return detailsOpen[1] ? "<details open>" : "<details>";
  }
  if (DETAILS_CLOSE_TAG_RE.test(tagToken)) {
    if (state.detailsDepth <= 0) return null;
    state.detailsDepth -= 1;
    state.summaryDepth = Math.min(state.summaryDepth, state.detailsDepth);
    return "</details>";
  }
  if (SUMMARY_OPEN_TAG_RE.test(tagToken)) {
    if (state.detailsDepth <= 0) return null;
    state.summaryDepth += 1;
    return "<summary>";
  }
  if (SUMMARY_CLOSE_TAG_RE.test(tagToken)) {
    if (state.summaryDepth <= 0) return null;
    state.summaryDepth -= 1;
    return "</summary>";
  }
  if (KBD_OPEN_TAG_RE.test(tagToken)) {
    state.kbdDepth += 1;
    return "<kbd>";
  }
  if (KBD_CLOSE_TAG_RE.test(tagToken)) {
    if (state.kbdDepth <= 0) return null;
    state.kbdDepth -= 1;
    return "</kbd>";
  }
  return null;
}

// Returns the exclusive end index of an HTML comment starting at `openIdx`, or `raw.length` if unclosed.
function findHtmlCommentEnd(raw: string, openIdx: number): number {
  if (raw.startsWith("<!-->", openIdx)) return openIdx + 5;
  if (raw.startsWith("<!--->", openIdx)) return openIdx + 6;
  const closeIdx = raw.indexOf("-->", openIdx + 4);
  return closeIdx === -1 ? raw.length : closeIdx + 3;
}

// Rewrites one mdast html payload so only exact whitelisted tags remain raw while all other `<` escape to text.
function sanitizeHtmlFragment(
  raw: string,
  state: SafeHtmlNestingState,
): { value: string; hasSafeTag: boolean } {
  let out = "";
  let cursor = 0;
  let hasSafeTag = false;

  while (cursor < raw.length) {
    const openIdx = raw.indexOf("<", cursor);
    if (openIdx === -1) {
      out += raw.slice(cursor);
      break;
    }
    out += raw.slice(cursor, openIdx);

    if (raw.startsWith("<!--", openIdx)) {
      const commentEnd = findHtmlCommentEnd(raw, openIdx);
      out += raw.slice(openIdx, commentEnd).replaceAll("<", "&lt;");
      cursor = commentEnd;
      continue;
    }

    const closeIdx = raw.indexOf(">", openIdx + 1);
    const nextOpenIdx = raw.indexOf("<", openIdx + 1);
    if (closeIdx !== -1 && (nextOpenIdx === -1 || closeIdx < nextOpenIdx)) {
      const canonical = matchSafeWhitelistedTag(
        raw.slice(openIdx, closeIdx + 1),
        state,
      );
      if (canonical !== null) {
        out += canonical;
        hasSafeTag = true;
        cursor = closeIdx + 1;
        continue;
      }
    }

    out += "&lt;";
    cursor = openIdx + 1;
  }

  return { value: out, hasSafeTag };
}

// Recursively neutralizes non-whitelisted mdast html nodes to plain text while preserving exact safe tags.
function rewriteHtmlNodesWithSafeWhitelist(
  node: MdastLikeNode,
  state: SafeHtmlNestingState,
): void {
  const children = node.children;
  if (!children) return;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!child) continue;
    if (child.type === "html") {
      const raw = child.value ?? "";
      const sanitized = sanitizeHtmlFragment(raw, state);
      children[i] = sanitized.hasSafeTag
        ? { type: "html", value: sanitized.value }
        : { type: "text", value: raw };
    } else {
      rewriteHtmlNodesWithSafeWhitelist(child, state);
    }
  }
}

// Remark plugin allowing only `<details>`/`<summary>`/`<br>`/`<kbd>` while escaping all other raw HTML to text.
export function escapeRawHtmlRemarkPlugin() {
  return (tree: MdastLikeNode) => {
    rewriteHtmlNodesWithSafeWhitelist(tree, {
      detailsDepth: 0,
      summaryDepth: 0,
      kbdDepth: 0,
    });
  };
}

// Defense-in-depth rehype sanitizer stripping unexpected attributes from whitelisted raw tags and blocking forbidden tags.
function sanitizeHastTree(node: HastLikeNode): void {
  const children = node.children;
  if (!children) return;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!child) continue;
    if (child.type === "element") {
      const tag = child.tagName?.toLowerCase() ?? "";
      if (FORBIDDEN_RAW_HAST_TAGS.has(tag)) {
        children[i] = { type: "text", value: "" };
        continue;
      }
      if (tag === "details") {
        const hasOpen = Boolean(
          child.properties &&
            Object.hasOwn(child.properties, "open") &&
            child.properties.open !== false,
        );
        child.properties = hasOpen ? { open: true } : {};
      } else if (tag === "summary" || tag === "br" || tag === "kbd") {
        child.properties = {};
      }
    }
    sanitizeHastTree(child);
  }
}

// Rehype plugin enforcing attribute restrictions on whitelisted `<details>`/`<summary>`/`<br>`/`<kbd>` elements.
export function enforceSafeHtmlRehypePlugin() {
  return (tree: HastLikeNode) => {
    sanitizeHastTree(tree);
  };
}
