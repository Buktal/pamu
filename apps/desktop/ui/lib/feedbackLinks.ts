/**
 * Pure, host-independent GitHub feedback URL builder and privacy boundary constants.
 * Mirrors `.github/ISSUE_TEMPLATE/bug_report.yml` (`environment` and `diagnostics` fields)
 * and enforces an explicit allowlist of non-sensitive query parameters (`template`, `title`,
 * `environment`, `diagnostics`).
 */
import type {
  DesktopUpdatePackagingKind,
  FailureCategory,
  HostPlatform,
  PermissionMode,
  TurnStatus,
} from "@pamu/contracts";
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

/** Canonical form field ID in `.github/ISSUE_TEMPLATE/bug_report.yml` for auto-filled thread diagnostics. */
export const BUG_REPORT_DIAGNOSTICS_FIELD_ID = "diagnostics";

/** Upper character cap for pre-filled `diagnostics` content so encoded issue URLs stay compact. */
export const MAX_BUG_REPORT_DIAGNOSTICS_CHARS = 1_600;

/** Strictly non-sensitive thread metadata allowed inside pre-filled bug report URLs. */
export interface ThreadBugReportContext {
  providerKind?: string | null;
  modelId?: string | null;
  reasoningEffort?: string | null;
  permissionMode?: PermissionMode | null;
  turnCount?: number | null;
  latestTurnStatus?: TurnStatus | null;
  failureCategory?: FailureCategory | null;
  errorId?: string | null;
}

export interface BugReportUrlOptions {
  version?: string | null;
  platform?: HostPlatform | null;
  packagingKind?: DesktopUpdatePackagingKind | null;
  errorId?: string | null;
  title?: string | null;
  threadContext?: ThreadBugReportContext | null;
}

const BUG_REPORT_TEMPLATE = "bug_report.yml";
const MAX_VERSION_CHARS = 32;
const MAX_ERROR_ID_CHARS = 64;
const MAX_TITLE_CHARS = 120;
const MAX_PROVIDER_CHARS = 48;
const MAX_MODEL_CHARS = 96;
const MAX_EFFORT_CHARS = 32;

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

// Normalizes a single-line non-sensitive identifier token and bounds its length.
function sanitizeSingleLineToken(
  raw: string | null | undefined,
  maxChars: number,
  stripWhitespace = false,
): string | null {
  if (typeof raw !== "string") return null;
  const preprocessed = stripWhitespace ? raw : raw.replace(/[\r\n\t]+/g, " ");
  const cleaned = stripAsciiControlCharacters(preprocessed);
  const normalized = stripWhitespace
    ? cleaned.replace(/\s+/g, "")
    : cleaned.replace(/\s+/g, " ").trim();
  const bounded = normalized.slice(0, maxChars);
  return bounded.length > 0 ? bounded : null;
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

const NIL_ERROR_ID = "00000000-0000-0000-0000-000000000000";

// Normalizes a traceable Pamu Error ID, suppressing blank, nil (`Uuid::nil()`), and synthetic turn IDs.
export function normalizeReportableErrorId(
  raw: string | null | undefined,
  excludedTurnId?: string | null,
): string | null {
  const cleaned = sanitizeSingleLineToken(raw, MAX_ERROR_ID_CHARS, true);
  if (!cleaned || cleaned === NIL_ERROR_ID) return null;
  if (excludedTurnId && cleaned === excludedTurnId.trim()) return null;
  return cleaned;
}

// Normalizes a traceable Pamu Error ID into a single-line whitespace-free token with bounded length.
function sanitizeErrorId(raw: string | null | undefined): string | null {
  return normalizeReportableErrorId(raw);
}

// Normalizes an optional short issue title into a single-line bounded heading.
function sanitizeTitle(raw: string | null | undefined): string | null {
  return sanitizeSingleLineToken(raw, MAX_TITLE_CHARS);
}

// Formats strictly non-sensitive thread metadata into a bounded Markdown diagnostics block.
export function formatThreadBugReportDiagnostics(
  context: ThreadBugReportContext,
): string | null {
  const bullets: string[] = [];

  const provider = sanitizeSingleLineToken(
    context.providerKind,
    MAX_PROVIDER_CHARS,
  );
  if (provider) {
    bullets.push(`- Agent: ${provider}`);
  }

  const model = sanitizeSingleLineToken(context.modelId, MAX_MODEL_CHARS);
  const effort = sanitizeSingleLineToken(
    context.reasoningEffort,
    MAX_EFFORT_CHARS,
  );
  if (model) {
    bullets.push(
      effort ? `- Model: ${model} (effort: ${effort})` : `- Model: ${model}`,
    );
  } else if (effort) {
    bullets.push(`- Reasoning effort: ${effort}`);
  }

  if (context.permissionMode) {
    bullets.push(`- Permission mode: ${context.permissionMode}`);
  }

  const turnCount =
    typeof context.turnCount === "number" &&
    Number.isFinite(context.turnCount) &&
    context.turnCount >= 0
      ? Math.floor(context.turnCount)
      : null;
  const status = context.latestTurnStatus ?? null;
  const category = context.failureCategory ?? null;
  if (turnCount !== null || status || category) {
    const details: string[] = [];
    if (status) details.push(`latest: ${status}`);
    if (category) details.push(`category: ${category}`);
    const turnSummary =
      turnCount !== null && details.length > 0
        ? `${turnCount} (${details.join(", ")})`
        : turnCount !== null
          ? String(turnCount)
          : details.join(", ");
    bullets.push(`- Turns: ${turnSummary}`);
  }

  const errorId = sanitizeErrorId(context.errorId);
  if (errorId) {
    bullets.push(`- Error ID: ${errorId}`);
  }

  if (bullets.length === 0) return null;

  return bullets.join("\n").slice(0, MAX_BUG_REPORT_DIAGNOSTICS_CHARS);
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

  const effectiveErrorId = options.errorId ?? options.threadContext?.errorId;
  const environment = formatFeedbackEnvironment({
    ...options,
    errorId: effectiveErrorId,
  });
  if (environment) {
    url.searchParams.set(BUG_REPORT_ENVIRONMENT_FIELD_ID, environment);
  }

  const diagnostics = options.threadContext
    ? formatThreadBugReportDiagnostics(options.threadContext)
    : null;
  if (diagnostics) {
    url.searchParams.set(BUG_REPORT_DIAGNOSTICS_FIELD_ID, diagnostics);
  }

  return url.toString();
}
