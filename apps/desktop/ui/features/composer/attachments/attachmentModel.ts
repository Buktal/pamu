/**
 * Pure domain helpers for turn attachments: sorting (images before generic files),
 * 8-file / 50 MiB submission guards, 15 KiB oversized-paste detection, byte formatting,
 * and proactive Provider inline-limit / path-fallback warning classification.
 */
import {
  MAX_STAGING_CONCURRENCY_PER_SCOPE,
  MAX_TURN_ATTACHMENTS,
  MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
  OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES,
  type ProviderCapabilities,
  type StageAttachmentInput,
  type TurnAttachmentMeta,
  type TurnAttachmentSource,
} from "@pamu/contracts";
import { extractPathBasename } from "@/features/workspaces";
import { formatByteSize } from "@/lib/format";
import { utf8ByteLength } from "@/lib/utils";

export {
  MAX_STAGING_CONCURRENCY_PER_SCOPE,
  MAX_TURN_ATTACHMENTS,
  MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
  OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES,
  utf8ByteLength,
};

export type ComposerAttachmentStatus =
  | "queued"
  | "staging"
  | "ready"
  | "failed";

export interface ComposerAttachmentItem {
  id: string;
  stagedId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  source: TurnAttachmentSource;
  status: ComposerAttachmentStatus;
  error: string | null;
  thumbnailDataUrl: string | null;
  retryInput: StageAttachmentInput;
  order: number;
}

export interface AttachmentSubmissionGuard {
  canSubmit: boolean;
  hasPending: boolean;
  hasFailed: boolean;
  exceedsCount: boolean;
  exceedsSize: boolean;
  totalBytes: number;
}

export type ProviderAttachmentWarningKind =
  | "inline_limit_lower"
  | "pdf_path_fallback"
  | "image_path_fallback"
  | "oversized_inline_fallback";

export interface ProviderAttachmentWarning {
  kind: ProviderAttachmentWarningKind;
  limitBytes?: number;
}

// Returns whether a MIME type represents a raster/previewable image attachment.
export function isImageAttachmentMime(mimeType: string): boolean {
  return mimeType.toLowerCase().startsWith("image/");
}

// Sorts attachments with image thumbnails strictly before generic file cards, preserving insertion order within each group.
export function sortComposerAttachments<
  T extends { mimeType: string; order?: number },
>(items: readonly T[]): T[] {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const aImg = isImageAttachmentMime(a.item.mimeType) ? 0 : 1;
      const bImg = isImageAttachmentMime(b.item.mimeType) ? 0 : 1;
      if (aImg !== bImg) return aImg - bImg;
      return (a.item.order ?? a.idx) - (b.item.order ?? b.idx);
    })
    .map((entry) => entry.item);
}

// Returns whether pasted plain text meets or exceeds the 15 KiB auto-attachment threshold.
export function shouldConvertPastedTextToAttachment(text: string): boolean {
  return utf8ByteLength(text) >= OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES;
}

// Generates a timestamped `.txt` filename for oversized pasted plain text.
export function createPastedTextFilename(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `pasted-text-${stamp}.txt`;
}

// Formats a raw byte count into compact human-readable KiB/MiB text.
export function formatAttachmentBytes(bytes: number): string {
  return formatByteSize(bytes, { maxUnit: "M" });
}

// Extracts the trailing basename from an arbitrary Windows or POSIX file path.
export function basenameFromPath(filePath: string): string {
  return extractPathBasename(filePath);
}

// Infers a tentative MIME type from a file name before Rust staging finishes sniffing bytes.
export function inferTentativeMime(fileName: string): string {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "pdf":
      return "application/pdf";
    case "md":
    case "markdown":
      return "text/markdown";
    case "json":
      return "application/json";
    case "txt":
    case "log":
      return "text/plain";
    default:
      return "application/octet-stream";
  }
}

// Evaluates whether the current composer attachments satisfy readiness, 8-file, and 50 MiB submission bounds.
export function evaluateAttachmentSubmissionGuard(
  items: readonly ComposerAttachmentItem[],
): AttachmentSubmissionGuard {
  const hasPending = items.some(
    (item) => item.status === "queued" || item.status === "staging",
  );
  const hasFailed = items.some((item) => item.status === "failed");
  const exceedsCount = items.length > MAX_TURN_ATTACHMENTS;
  const totalBytes = items.reduce((sum, item) => sum + item.sizeBytes, 0);
  const exceedsSize = totalBytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES;
  return {
    canSubmit: !hasPending && !hasFailed && !exceedsCount && !exceedsSize,
    hasPending,
    hasFailed,
    exceedsCount,
    exceedsSize,
    totalBytes,
  };
}

// Computes proactive warnings when the active provider's native inline cap is below 50 MiB or lacks image/PDF inline support.
export function evaluateProviderAttachmentWarnings(
  items: readonly Pick<ComposerAttachmentItem, "mimeType" | "sizeBytes">[],
  capabilities: ProviderCapabilities | null | undefined,
): ProviderAttachmentWarning[] {
  if (!capabilities || items.length === 0) return [];
  const warnings: ProviderAttachmentWarning[] = [];

  const hasImage = items.some((item) => isImageAttachmentMime(item.mimeType));
  const hasPdf = items.some(
    (item) => item.mimeType.toLowerCase() === "application/pdf",
  );
  const effectiveSingleCap = capabilities.maxInlineAttachmentBytes;
  const effectiveTotalCap = capabilities.maxInlineTotalBytes;

  if (hasImage && !capabilities.imageInline) {
    warnings.push({ kind: "image_path_fallback" });
  }
  if (hasPdf && !capabilities.pdfInline) {
    warnings.push({ kind: "pdf_path_fallback" });
  }

  const inlineableItems = items.filter(
    (item) =>
      (capabilities.imageInline && isImageAttachmentMime(item.mimeType)) ||
      (capabilities.pdfInline &&
        item.mimeType.toLowerCase() === "application/pdf"),
  );
  const inlineTotal = inlineableItems.reduce(
    (sum, item) => sum + item.sizeBytes,
    0,
  );
  const exceedsProviderCap =
    (effectiveSingleCap !== null &&
      inlineableItems.some((item) => item.sizeBytes > effectiveSingleCap)) ||
    (effectiveTotalCap !== null && inlineTotal > effectiveTotalCap);

  if (exceedsProviderCap) {
    const cap =
      effectiveTotalCap !== null && effectiveSingleCap !== null
        ? Math.min(effectiveTotalCap, effectiveSingleCap)
        : (effectiveTotalCap ?? effectiveSingleCap ?? undefined);
    warnings.push({ kind: "oversized_inline_fallback", limitBytes: cap });
  } else {
    const lowestCap =
      effectiveTotalCap !== null && effectiveSingleCap !== null
        ? Math.min(effectiveTotalCap, effectiveSingleCap)
        : (effectiveTotalCap ?? effectiveSingleCap);
    if (
      lowestCap !== null &&
      lowestCap < MAX_TURN_ATTACHMENTS_TOTAL_BYTES &&
      inlineableItems.length > 0
    ) {
      warnings.push({ kind: "inline_limit_lower", limitBytes: lowestCap });
    }
  }

  return warnings;
}

// Converts ready composer attachment items into lightweight `TurnAttachmentMeta` entries for `TurnInput`.
export function toTurnAttachmentMetas(
  items: readonly ComposerAttachmentItem[],
): TurnAttachmentMeta[] {
  return sortComposerAttachments(items)
    .filter((item) => item.status === "ready")
    .map((item) => ({
      id: item.stagedId,
      fileName: item.fileName,
      mimeType: item.mimeType,
      sizeBytes: item.sizeBytes,
      source: item.source,
      delivery: "path_reference",
      claimedPath: null,
      thumbnailDataUrl: item.thumbnailDataUrl,
    }));
}
