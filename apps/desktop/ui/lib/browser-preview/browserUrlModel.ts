/**
 * Pure URL classification, normalization, tab-title formatting, and web-element quote construction
 * for the right-pane built-in browser preview (zero feature/component imports).
 */
import {
  MAX_SELECTION_QUOTE_CHARS,
  MAX_WEB_ELEMENT_HTML_CHARS,
  MAX_WEB_ELEMENT_TEXT_CHARS,
  type PickedWebElement,
} from "@pamu/contracts";
import type { SelectionQuotePayload } from "@/lib/selection-quotes";

export const DEFAULT_BROWSER_URL = "about:blank";

export type ExternalLinkOpenTarget = "browser-pane" | "system-browser";

export type NormalizeBrowserAddressResult =
  | { ok: true; url: string }
  | { ok: false; reason: "empty" | "unsupported_protocol" | "invalid_url" };

const HTML_EXTENSION_PATTERN = /\.html?$/i;
const EXPLICIT_SCHEME_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const HOST_PORT_PATTERN = /^[^/\s?#]+:\d+(?:[/?#]|$)/;
const BARE_IPV6_PATTERN = /^::1(?:[/?#]|$)/;

// Returns whether a workspace path points to a standalone `.html` or `.htm` file.
export function isHtmlWorkspacePath(relativePath: string): boolean {
  const clean = relativePath.split(/[?#]/, 1)[0] ?? "";
  return HTML_EXTENSION_PATTERN.test(clean.trim());
}

// Mirrors `apps/desktop/src-tauri/src/browser_preview/url_policy.rs::is_tauri_bundle_host`.
export function isTauriBundleHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === "tauri.localhost" || lower.endsWith(".tauri.localhost");
}

// Checks whether an `http:` or `https:` URL points at Tauri's privileged bundle origin.
export function isTauriBundleUrl(rawUrl: string): boolean {
  try {
    return isTauriBundleHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

// Checks whether an IPv4 literal belongs to loopback or RFC1918 private ranges.
function isPrivateOrLoopbackIpv4(hostname: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  return (
    a === 127 ||
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31)
  );
}

// Returns whether a hostname targets a local development server (excluding `tauri.localhost`).
export function isLocalDevelopmentHost(rawHostname: string): boolean {
  const hostname = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!hostname || isTauriBundleHost(hostname)) return false;
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "::1" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".test") ||
    isPrivateOrLoopbackIpv4(hostname)
  );
}

// Returns whether an `http:` or `https:` URL points to a local development origin.
export function isLocalDevelopmentBrowserUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return isLocalDevelopmentHost(parsed.hostname);
  } catch {
    return false;
  }
}

// Decides default left-click routing for allowlisted external Markdown links.
export function resolveExternalLinkOpenTarget(
  rawUrl: string,
): ExternalLinkOpenTarget {
  return isLocalDevelopmentBrowserUrl(rawUrl)
    ? "browser-pane"
    : "system-browser";
}

// Validates and normalizes user-entered address bar text into an allowed preview URL.
export function normalizeBrowserAddressInput(
  raw: string,
): NormalizeBrowserAddressResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  if (trimmed.toLowerCase() === DEFAULT_BROWSER_URL) {
    return { ok: true, url: DEFAULT_BROWSER_URL };
  }
  const schemeMatch = EXPLICIT_SCHEME_PATTERN.exec(trimmed);
  const explicitScheme = schemeMatch?.[1]?.toLowerCase() ?? null;
  let candidate = trimmed;
  if (BARE_IPV6_PATTERN.test(trimmed)) {
    candidate = `http://[::1]${trimmed.slice(3)}`;
  } else if (trimmed.startsWith("[::1]")) {
    candidate = `http://${trimmed}`;
  } else if (explicitScheme && !HOST_PORT_PATTERN.test(trimmed)) {
    if (explicitScheme !== "http" && explicitScheme !== "https") {
      return { ok: false, reason: "unsupported_protocol" };
    }
  } else {
    const hostPart = trimmed.split(/[/:?#]/, 1)[0] ?? "";
    const useHttp =
      isLocalDevelopmentHost(hostPart) || HOST_PORT_PATTERN.test(trimmed);
    candidate = `${useHttp ? "http" : "https"}://${trimmed}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, reason: "unsupported_protocol" };
    }
    if (!parsed.hostname || isTauriBundleHost(parsed.hostname)) {
      return { ok: false, reason: "unsupported_protocol" };
    }
    return { ok: true, url: parsed.toString() };
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
}

// Derives a concise right-pane tab label from page title, URL host/path, or fallback copy.
export function formatBrowserTabTitle(params: {
  title?: string | null;
  url: string;
  fallback: string;
}): string {
  const trimmedTitle = params.title?.trim();
  if (trimmedTitle) return trimmedTitle;
  const trimmedUrl = params.url.trim();
  if (!trimmedUrl || trimmedUrl === DEFAULT_BROWSER_URL) {
    return params.fallback;
  }
  try {
    const parsed = new URL(trimmedUrl);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}`;
  } catch {
    return trimmedUrl;
  }
}

// Clamps a string to `maxChars` appending an ellipsis when truncated.
function clampText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  return trimmed.length > maxChars
    ? `${trimmed.slice(0, maxChars - 1)}…`
    : trimmed;
}

// Converts a picked cross-origin DOM element into a bounded `sourceKind: "web"` quote payload.
export function buildWebElementSelectionQuote(
  element: PickedWebElement,
): SelectionQuotePayload {
  const preview = clampText(element.textPreview, MAX_WEB_ELEMENT_TEXT_CHARS);
  const label = element.selector || `<${element.tagName}>`;
  const rawText = preview ? `${label}: ${preview}` : label;
  return {
    text: clampText(rawText, MAX_SELECTION_QUOTE_CHARS),
    sourceKind: "web",
    path: element.pageUrl,
    webElement: {
      pageUrl: element.pageUrl,
      pageTitle: clampText(element.pageTitle, 200),
      selector: clampText(element.selector, 300),
      tagName: element.tagName.toLowerCase(),
      ...(element.elementId ? { elementId: element.elementId } : {}),
      classes: element.classes.slice(0, 16),
      ...(element.role ? { role: element.role } : {}),
      ...(element.ariaLabel ? { ariaLabel: element.ariaLabel } : {}),
      outerHtmlPreview: clampText(
        element.outerHtmlPreview,
        MAX_WEB_ELEMENT_HTML_CHARS,
      ),
      rect: {
        x: element.rect.x,
        y: element.rect.y,
        width: element.rect.width,
        height: element.rect.height,
      },
      computedStyle: {
        color: element.computedStyle.color,
        backgroundColor: element.computedStyle.backgroundColor,
        fontSize: element.computedStyle.fontSize,
        fontFamily: element.computedStyle.fontFamily,
      },
    },
  };
}
