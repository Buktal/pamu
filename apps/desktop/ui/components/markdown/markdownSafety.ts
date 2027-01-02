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

const SAFE_DATA_IMAGE_PREFIX =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i;
const WORKSPACE_IMAGE_EXT_PATTERN =
  /\.(?:png|jpe?g|gif|webp|bmp|ico|svg)(?:[?#].*)?$/i;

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

// Recursively rewrites mdast html nodes into inert literal text nodes so raw HTML never mounts as DOM.
function rewriteHtmlNodesToText(node: MdastLikeNode): void {
  const children = node.children;
  if (!children) return;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!child) continue;
    if (child.type === "html") {
      children[i] = { type: "text", value: child.value ?? "" };
    } else {
      rewriteHtmlNodesToText(child);
    }
  }
}

// Remark plugin that neutralizes all raw HTML blocks and inline HTML tags into escaped plain text.
export function escapeRawHtmlRemarkPlugin() {
  return (tree: MdastLikeNode) => {
    rewriteHtmlNodesToText(tree);
  };
}
