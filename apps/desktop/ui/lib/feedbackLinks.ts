/**
 * Pure, host-independent GitHub feedback URL builder and privacy boundary constants.
 * Mirrors `.github/ISSUE_TEMPLATE/bug_report.yml` (`environment` field) and enforces an explicit
 * allowlist of non-sensitive query parameters (`template`, `title`, `environment`).
 */
import type { DesktopUpdatePackagingKind, HostPlatform } from "@pamu/contracts";
import { stripAsciiControlCharacters } from "./externalUrl";

/** Canonical Early Preview installation and troubleshooting guide URL. */
export const PAMU_INSTALL_GUIDE_URL =
  "https://github.com/Buktal/pamu/blob/main/docs/user/guide.md";

/** Canonical GitHub new-issue entry point used with the structured bug report form. */
export const PAMU_BUG_REPORT_BASE_URL =
  "https://github.com/Buktal/pamu/issues/new";

/** Canonical GitHub Discussions Ideas category for feature proposals. */
export const PAMU_DISCUSSIONS_IDEAS_URL =
  "https://github.com/Buktal/pamu/discussions/categories/ideas";

/** Canonical form field ID in `.github/ISSUE_TEMPLATE/bug_report.yml` for version, OS, and Error ID. */
export const BUG_REPORT_ENVIRONMENT_FIELD_ID = "environment";

export interface BugReportUrlOptions {
  version?: string | null;
  platform?: HostPlatform | null;
  packagingKind?: DesktopUpdatePackagingKind | null;
  errorId?: string | null;
  title?: string | null;
}

const BUG_REPORT_TEMPLATE = "bug_report.yml";
const MAX_VERSION_CHARS = 32;
const MAX_ERROR_ID_CHARS = 64;
const MAX_TITLE_CHARS = 120;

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

// Formats non-empty version, OS/packaging label, and Pamu Error ID into a concise single-line summary.
export function formatFeedbackEnvironment(
  options: Pick<
    BugReportUrlOptions,
    "version" | "platform" | "packagingKind" | "errorId"
  >,
): string | null {
  const parts: string[] = [];

  const version = sanitizeVersion(options.version);
  if (version) {
    parts.push(`Pamu ${version}`);
  }

  if (options.platform) {
    const osLabel = PLATFORM_LABELS[options.platform];
    const packageLabel = options.packagingKind
      ? PACKAGING_LABELS[options.packagingKind]
      : undefined;
    parts.push(packageLabel ? `${osLabel} (${packageLabel})` : osLabel);
  }

  const errorId = sanitizeErrorId(options.errorId);
  if (errorId) {
    parts.push(`Error ID: ${errorId}`);
  }

  return parts.length > 0 ? parts.join(", ") : null;
}

// Builds a pre-filled GitHub Bug Report URL using strictly allowlisted non-sensitive query fields.
export function buildBugReportUrl(options: BugReportUrlOptions = {}): string {
  const url = new URL(PAMU_BUG_REPORT_BASE_URL);
  url.searchParams.set("template", BUG_REPORT_TEMPLATE);

  const title = sanitizeTitle(options.title);
  if (title) {
    url.searchParams.set("title", title);
  }

  const environment = formatFeedbackEnvironment(options);
  if (environment) {
    url.searchParams.set(BUG_REPORT_ENVIRONMENT_FIELD_ID, environment);
  }

  return url.toString();
}
