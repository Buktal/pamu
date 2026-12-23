/**
 * Pure formatting and view-model helpers for the desktop auto-updater UI.
 * Keeps titlebar pill visibility, progress text, packaging labels, and external download URL resolution deterministic.
 */
import {
  DEFAULT_RELEASES_PAGE_URL,
  type DesktopUpdateDownloadProgress,
  type DesktopUpdateErrorContext,
  type DesktopUpdatePackagingKind,
  type DesktopUpdateState,
  type DesktopUpdateStatus,
  type UpdaterMessageCode,
} from "@pamu/contracts";
import { clamp } from "es-toolkit";
import type { SimpleTranslateFn, TranslationKey } from "@/i18n";
import { classifyExternalUrl } from "@/lib/externalUrl";
import { formatByteSize } from "@/lib/format";

// Returns whether the restrained titlebar update pill should be rendered for the given status.
export function shouldShowTitleBarUpdatePill(
  status: DesktopUpdateStatus,
): boolean {
  return (
    status === "available" ||
    status === "downloading" ||
    status === "downloaded"
  );
}

// Returns whether the update dialog must stay non-dismissible while host settlement or install is running.
export function isUpdateDialogLocked(status: DesktopUpdateStatus): boolean {
  return status === "preparing" || status === "installing";
}

// Returns the target version string to display in the titlebar pill and update dialog header.
export function resolveTargetUpdateVersion(
  state: DesktopUpdateState,
): string | null {
  return state.downloadedVersion ?? state.availableVersion;
}

// Formats a host packaging kind into a concise badge label for Settings -> About and UpdateStatusDialog.
export function formatPackagingKindLabel(
  kind: DesktopUpdatePackagingKind,
  translate: SimpleTranslateFn,
): string {
  switch (kind) {
    case "nsis":
      return "NSIS";
    case "dmg":
      return "DMG";
    case "appimage":
      return "AppImage";
    case "deb":
      return "DEB";
    case "dev":
      return "Dev";
    default:
      return translate("updater.packagingUnknown");
  }
}

// Formats a byte count into a human-readable KB or MB label for download progress display.
export function formatDownloadBytes(bytes: number): string {
  return formatByteSize(bytes, {
    standard: "jedec",
    minUnit: "K",
    maxUnit: "M",
    decimals: { K: 0, M: 1 },
    clampPositiveMinUnit: true,
  });
}

// Computes clamped progress percentage and formatted MB summary text for streaming update downloads.
export function formatDownloadProgressSummary(
  progress: DesktopUpdateDownloadProgress | null,
): { percent: number; detailLabel: string | null } {
  if (!progress) {
    return { percent: 0, detailLabel: null };
  }
  const downloadedLabel = formatDownloadBytes(progress.downloadedBytes);
  const derivedPercent =
    progress.percent !== null
      ? progress.percent
      : progress.totalBytes && progress.totalBytes > 0
        ? Math.round((progress.downloadedBytes / progress.totalBytes) * 100)
        : null;
  const clampedPercent =
    derivedPercent !== null ? clamp(Math.round(derivedPercent), 0, 100) : 0;

  if (progress.totalBytes && progress.totalBytes > 0) {
    const totalLabel = formatDownloadBytes(progress.totalBytes);
    return {
      percent: clampedPercent,
      detailLabel: `${downloadedLabel} / ${totalLabel} (${clampedPercent}%)`,
    };
  }
  if (derivedPercent !== null) {
    return {
      percent: clampedPercent,
      detailLabel: `${downloadedLabel} (${clampedPercent}%)`,
    };
  }
  return {
    percent: 0,
    detailLabel: downloadedLabel,
  };
}

// Formats an ISO 8601 release timestamp into a localized date label, returning null when absent or invalid.
export function formatReleaseDate(
  isoDate: string | null,
  locale: string,
): string | null {
  if (!isoDate || isoDate.trim().length === 0) return null;
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(parsed);
  } catch {
    return parsed.toISOString().slice(0, 10);
  }
}

// Resolves a safe external release download URL, routing manual Linux `.deb` installs to the release tag page instead of `.AppImage`.
export function resolveExternalDownloadUrl(state: DesktopUpdateState): string {
  const isManualDeb =
    !state.inAppUpdateSupported && state.packagingKind === "deb";
  if (state.downloadUrl) {
    const classified = classifyExternalUrl(state.downloadUrl);
    const pointsToAppImage = /\.appimage(?:[?#].*)?$/i.test(state.downloadUrl);
    if (classified.kind === "allowed" && !(isManualDeb && pointsToAppImage)) {
      return classified.url;
    }
  }
  if (isManualDeb) {
    const targetVersion = resolveTargetUpdateVersion(state)?.replace(/^v/i, "");
    if (targetVersion && targetVersion.trim().length > 0) {
      const releasesRoot = DEFAULT_RELEASES_PAGE_URL.replace(/\/latest$/, "");
      return `${releasesRoot}/tag/v${targetVersion.trim()}`;
    }
  }
  return DEFAULT_RELEASES_PAGE_URL;
}

// Maps an updater failure context into its localized i18n message key.
export function getUpdateErrorContextKey(
  context: DesktopUpdateErrorContext | null,
): TranslationKey {
  switch (context) {
    case "check":
      return "updater.errorContextCheck";
    case "download":
      return "updater.errorContextDownload";
    case "verify":
      return "updater.errorContextVerify";
    case "install":
      return "updater.errorContextInstall";
    default:
      return "updater.errorContextGeneric";
  }
}

// Maps a structured updater message code exhaustively into its localized i18n key.
export function getUpdaterMessageCodeKey(
  code: UpdaterMessageCode,
): TranslationKey {
  switch (code) {
    case "disabled_by_env":
      return "updater.messageDisabledByEnv";
    case "endpoint_invalid_url":
      return "updater.messageEndpointInvalidUrl";
    case "endpoint_https_required":
      return "updater.messageEndpointHttpsRequired";
    case "endpoint_embedded_credentials":
      return "updater.messageEndpointEmbeddedCredentials";
    case "check_failed":
      return "updater.messageCheckFailed";
    case "download_failed":
      return "updater.messageDownloadFailed";
    case "download_size_exceeded":
      return "updater.messageDownloadSizeExceeded";
    case "download_timeout":
      return "updater.messageDownloadTimeout";
    case "signature_verification_failed":
      return "updater.messageSignatureVerificationFailed";
    case "data_action_in_progress":
      return "updater.messageDataActionInProgress";
    case "version_withdrawn":
      return "updater.messageVersionWithdrawn";
    case "version_superseded":
      return "updater.messageVersionSuperseded";
    case "host_exiting":
      return "updater.messageHostExiting";
    case "install_failed":
      return "updater.messageInstallFailed";
    case "install_failed_post_settlement":
      return "updater.messageInstallFailedPostSettlement";
  }
}

// Resolves the localized body text for an updater error or status banner from structured messageCode first.
export function resolveUpdaterBannerMessage(
  state: DesktopUpdateState,
  translate: SimpleTranslateFn,
): string {
  if (state.messageCode) {
    return translate(getUpdaterMessageCodeKey(state.messageCode));
  }
  const trimmed = state.message?.trim();
  if (trimmed && trimmed.length > 0) {
    return trimmed;
  }
  return translate("updater.errorFallbackMessage");
}

// Truncates Markdown release notes before the first folded `<details>` section for compact in-app display.
export function extractUpdateDialogReleaseNotes(
  notes: string | null | undefined,
): string {
  if (typeof notes !== "string") return "";
  const trimmedFull = notes.trim();
  if (trimmedFull.length === 0) return "";
  const detailsMatch = /<details\b/i.exec(trimmedFull);
  if (!detailsMatch) return trimmedFull;
  const leading = trimmedFull.slice(0, detailsMatch.index).trim();
  return leading.length > 0 ? leading : trimmedFull;
}
