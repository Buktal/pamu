/**
 * Pure, host-independent GitHub feedback URL builder and privacy boundary.
 * Mirrors `.github/ISSUE_TEMPLATE/bug_report.yml` area options and enforces an explicit
 * allowlist of non-sensitive query parameters (`template`, `title`, `area`, `version`,
 * `environment`, `error_id`) so local paths, credentials, and raw logs never enter URLs.
 */
import type { DesktopUpdatePackagingKind, HostPlatform } from "@pamu/contracts";

/** Canonical Early Preview installation and troubleshooting guide URL. */
export const PAMU_INSTALL_GUIDE_URL =
  "https://github.com/Buktal/pamu/blob/main/docs/user/install.md";

/** Canonical privacy, local data ownership, and execution safety disclosure URL. */
export const PAMU_PRIVACY_DOC_URL =
  "https://github.com/Buktal/pamu/blob/main/PRIVACY.md";

/** Canonical generated third-party open-source license notices URL. */
export const PAMU_THIRD_PARTY_NOTICES_URL =
  "https://github.com/Buktal/pamu/blob/main/THIRD-PARTY-NOTICES.md";

/** Canonical GitHub new-issue entry point used with the structured bug report form. */
export const PAMU_BUG_REPORT_BASE_URL =
  "https://github.com/Buktal/pamu/issues/new";

/** Canonical GitHub Discussions Ideas category for feature proposals. */
export const PAMU_DISCUSSIONS_IDEAS_URL =
  "https://github.com/Buktal/pamu/discussions/categories/ideas";

/** Canonical area dropdown options matching `.github/ISSUE_TEMPLATE/bug_report.yml` verbatim. */
export const BUG_REPORT_AREAS = [
  "Desktop UI & Shell",
  "Thread & Turn Execution",
  "Providers & CLI Discovery",
  "Workspace Files, Git & Terminal",
  "Auto-Updater & Diagnostics",
  "Packaging, Install & CI",
  "Docs",
  "Not sure",
] as const;

export type BugReportArea = (typeof BUG_REPORT_AREAS)[number];

export interface BugReportUrlOptions {
  version?: string | null;
  platform?: HostPlatform | null;
  packagingKind?: DesktopUpdatePackagingKind | null;
  area?: BugReportArea;
  errorId?: string | null;
  title?: string | null;
}

const BUG_REPORT_TEMPLATE = "bug_report.yml";
const MAX_VERSION_CHARS = 32;
const MAX_ERROR_ID_CHARS = 64;
const MAX_TITLE_CHARS = 120;

const BUG_REPORT_AREA_SET: ReadonlySet<string> = new Set(BUG_REPORT_AREAS);

const PLATFORM_LABELS: Record<HostPlatform, string> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
};

const PACKAGING_LABELS: Partial<Record<DesktopUpdatePackagingKind, string>> = {
  nsis: "NSIS",
  dmg: "DMG",
  appimage: "AppImage",
  deb: "DEB",
  dev: "Dev",
};

// Strips ASCII control characters from a candidate query string value.
function stripAsciiControlCharacters(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) {
      out += raw[i];
    }
  }
  return out;
}

// Normalizes a Pamu version string by trimming, stripping a leading `v`, and capping length.
function sanitizeVersion(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = stripAsciiControlCharacters(raw)
    .trim()
    .replace(/^v/i, "")
    .replace(/\s+/g, "")
    .slice(0, MAX_VERSION_CHARS);
  return cleaned.length > 0 ? cleaned : null;
}

// Normalizes a traceable Pamu Error ID into a single-line whitespace-free token with bounded length.
function sanitizeErrorId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = stripAsciiControlCharacters(raw)
    .replace(/\s+/g, "")
    .slice(0, MAX_ERROR_ID_CHARS);
  return cleaned.length > 0 ? cleaned : null;
}

// Normalizes an optional short issue title into a single-line bounded heading.
function sanitizeTitle(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const collapsed = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cleaned = stripAsciiControlCharacters(collapsed)
    .trim()
    .slice(0, MAX_TITLE_CHARS);
  return cleaned.length > 0 ? cleaned : null;
}

// Formats OS platform and optional packaging kind into a concise, host-agnostic environment label.
export function formatFeedbackEnvironment(
  platform: HostPlatform,
  packagingKind?: DesktopUpdatePackagingKind | null,
): string {
  const osLabel = PLATFORM_LABELS[platform];
  const packageLabel = packagingKind
    ? PACKAGING_LABELS[packagingKind]
    : undefined;
  return packageLabel ? `${osLabel} (${packageLabel})` : osLabel;
}

// Builds a pre-filled GitHub Bug Report URL using strictly allowlisted non-sensitive query fields.
export function buildBugReportUrl(options: BugReportUrlOptions = {}): string {
  const url = new URL(PAMU_BUG_REPORT_BASE_URL);
  url.searchParams.set("template", BUG_REPORT_TEMPLATE);

  const title = sanitizeTitle(options.title);
  if (title) {
    url.searchParams.set("title", title);
  }

  if (options.area && BUG_REPORT_AREA_SET.has(options.area)) {
    url.searchParams.set("area", options.area);
  }

  const version = sanitizeVersion(options.version);
  if (version) {
    url.searchParams.set("version", version);
  }

  if (options.platform && options.platform in PLATFORM_LABELS) {
    url.searchParams.set(
      "environment",
      formatFeedbackEnvironment(options.platform, options.packagingKind),
    );
  }

  const errorId = sanitizeErrorId(options.errorId);
  if (errorId) {
    url.searchParams.set("error_id", errorId);
  }

  return url.toString();
}
