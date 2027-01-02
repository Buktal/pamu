/**
 * Pure multi-type read-only file preview classifier and formatting utilities.
 * Routes `WorkspaceFilePreview` DTOs into code, high-line plain text, Markdown, safe base64 SVG,
 * static raster image, oversized image, and binary preview descriptors without ever emitting inline SVG DOM.
 */
import type {
  WorkspaceDocumentPreviewKind,
  WorkspaceFilePreview,
} from "@pamu/contracts";
import { HIGH_LINE_COUNT_THRESHOLD } from "@/components/code-view/codeViewModel";
import { encodeUtf8ToBase64, formatByteSize } from "@/lib/format";

/** Mirrors the leading prefix byte cap returned for truncated text/diff previews in `core/runtime/`. */
export const TRUNCATED_PREVIEW_PREFIX_BYTES = 262_144;

export type PreviewViewMode = "rendered" | "source";

export type ClassifiedFilePreview =
  | {
      kind: "code";
      relativePath: string;
      content: string;
      byteLength: number;
      lineCount: number;
      truncated: boolean;
      editable: boolean;
      encoding: string | null;
      limitBytes: number;
      extension: string | null;
      highLineMode: boolean;
    }
  | {
      kind: "markdown";
      relativePath: string;
      content: string;
      byteLength: number;
      lineCount: number;
      truncated: boolean;
      editable: boolean;
      encoding: string | null;
      limitBytes: number;
      extension: string;
      defaultMode: PreviewViewMode;
    }
  | {
      kind: "svg";
      relativePath: string;
      content: string;
      byteLength: number;
      lineCount: number;
      truncated: boolean;
      editable: boolean;
      encoding: string | null;
      limitBytes: number;
      safeDataUrl: string | null;
      defaultMode: PreviewViewMode;
    }
  | {
      kind: "image";
      relativePath: string;
      mimeType: string;
      byteLength: number;
      dataUrl: string;
    }
  | {
      kind: "too_large_image";
      relativePath: string;
      mimeType: string;
      byteLength: number;
      limitBytes: number;
    }
  | {
      kind: "document";
      relativePath: string;
      documentKind: WorkspaceDocumentPreviewKind;
      mimeType: string;
      byteLength: number;
      dataBase64: string;
    }
  | {
      kind: "too_large_document";
      relativePath: string;
      documentKind: WorkspaceDocumentPreviewKind;
      mimeType: string;
      byteLength: number;
      limitBytes: number;
    }
  | {
      kind: "binary";
      relativePath: string;
      byteLength: number;
      extension: string | null;
      mimeType: string | null;
    };

const MARKDOWN_EXTENSIONS = new Set(["md", "mdx", "markdown"]);

// Extracts a normalized lowercase extension from an optional extension field or relative path.
function resolveExtension(
  extension: string | null,
  relativePath: string,
): string | null {
  const explicit = extension?.trim().toLowerCase();
  if (explicit) return explicit;
  const leaf = relativePath.split("/").pop() ?? relativePath;
  const dot = leaf.lastIndexOf(".");
  if (dot <= 0 || dot === leaf.length - 1) return null;
  return leaf.slice(dot + 1).toLowerCase();
}

// Classifies a backend `WorkspaceFilePreview` payload into a concrete UI rendering route.
export function classifyWorkspaceFilePreview(
  preview: WorkspaceFilePreview,
  highLineThreshold: number = HIGH_LINE_COUNT_THRESHOLD,
): ClassifiedFilePreview {
  if (preview.kind === "image") {
    return {
      kind: "image",
      relativePath: preview.relativePath,
      mimeType: preview.mimeType,
      byteLength: preview.byteLength,
      dataUrl: `data:${preview.mimeType};base64,${preview.dataBase64}`,
    };
  }
  if (preview.kind === "too_large_image") {
    return {
      kind: "too_large_image",
      relativePath: preview.relativePath,
      mimeType: preview.mimeType,
      byteLength: preview.byteLength,
      limitBytes: preview.limitBytes,
    };
  }
  if (preview.kind === "document") {
    return {
      kind: "document",
      relativePath: preview.relativePath,
      documentKind: preview.documentKind,
      mimeType: preview.mimeType,
      byteLength: preview.byteLength,
      dataBase64: preview.dataBase64,
    };
  }
  if (preview.kind === "too_large_document") {
    return {
      kind: "too_large_document",
      relativePath: preview.relativePath,
      documentKind: preview.documentKind,
      mimeType: preview.mimeType,
      byteLength: preview.byteLength,
      limitBytes: preview.limitBytes,
    };
  }
  if (preview.kind === "binary") {
    return {
      kind: "binary",
      relativePath: preview.relativePath,
      byteLength: preview.byteLength,
      extension: preview.extension,
      mimeType: preview.mimeType,
    };
  }

  const ext = resolveExtension(preview.extension, preview.relativePath);
  const encoding = preview.encoding ?? null;
  if (ext && MARKDOWN_EXTENSIONS.has(ext)) {
    return {
      kind: "markdown",
      relativePath: preview.relativePath,
      content: preview.content,
      byteLength: preview.byteLength,
      lineCount: preview.lineCount,
      truncated: preview.truncated,
      editable: preview.editable,
      encoding,
      limitBytes: preview.limitBytes,
      extension: ext,
      defaultMode: preview.truncated ? "source" : "rendered",
    };
  }

  if (ext === "svg") {
    const safeDataUrl = preview.truncated
      ? null
      : `data:image/svg+xml;base64,${encodeUtf8ToBase64(preview.content)}`;
    return {
      kind: "svg",
      relativePath: preview.relativePath,
      content: preview.content,
      byteLength: preview.byteLength,
      lineCount: preview.lineCount,
      truncated: preview.truncated,
      editable: preview.editable,
      encoding,
      limitBytes: preview.limitBytes,
      safeDataUrl,
      defaultMode: preview.truncated ? "source" : "rendered",
    };
  }

  return {
    kind: "code",
    relativePath: preview.relativePath,
    content: preview.content,
    byteLength: preview.byteLength,
    lineCount: preview.lineCount,
    truncated: preview.truncated,
    editable: preview.editable,
    encoding,
    limitBytes: preview.limitBytes,
    extension: ext,
    highLineMode: preview.lineCount > highLineThreshold,
  };
}

// Splits a POSIX workspace-relative path into non-empty breadcrumb segments.
export function splitBreadcrumbSegments(relativePath: string): string[] {
  return relativePath
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0);
}

// Formats a raw byte count into compact human-readable units (B / KiB / MiB / GiB).
export function formatFileByteSize(bytes: number): string {
  return formatByteSize(bytes, { decimals: { M: 2 } });
}

// Sanitizes preview error strings by stripping any absolute workspace root prefix.
export function sanitizePreviewErrorMessage(
  error: unknown,
  workspacePath?: string | null,
): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error);
  if (!workspacePath) return raw;
  const variants = new Set([
    workspacePath,
    workspacePath.replace(/\\/g, "/"),
    workspacePath.replace(/\//g, "\\"),
  ]);
  let safe = raw;
  for (const variant of variants) {
    if (variant.length > 1) {
      safe = safe.split(variant).join("");
    }
  }
  return safe.trim() || raw;
}

export interface PendingPreviewLineScrollInput {
  codeTargetPath: string | null;
  targetLineNumber: number | null;
  targetLineNonce: number | null;
  viewerReady: boolean;
  lastAppliedScrollKey: string | null;
}

export interface PendingPreviewLineScrollResult {
  nextAppliedScrollKey: string | null;
  scrollTarget: {
    id: string;
    lineNumber: number;
  } | null;
}

// Reconciles pending grep line jumps across unready worker pools, idle rebuilds, and repeated clicks.
export function resolvePendingPreviewLineScroll({
  codeTargetPath,
  targetLineNumber,
  targetLineNonce,
  viewerReady,
  lastAppliedScrollKey,
}: PendingPreviewLineScrollInput): PendingPreviewLineScrollResult {
  if (
    !codeTargetPath ||
    targetLineNumber === null ||
    targetLineNonce === null ||
    !viewerReady
  ) {
    return { nextAppliedScrollKey: null, scrollTarget: null };
  }
  const scrollKey = `${codeTargetPath}:${targetLineNonce}:${targetLineNumber}`;
  if (lastAppliedScrollKey === scrollKey) {
    return { nextAppliedScrollKey: lastAppliedScrollKey, scrollTarget: null };
  }
  return {
    nextAppliedScrollKey: scrollKey,
    scrollTarget: {
      id: `file:${codeTargetPath}`,
      lineNumber: targetLineNumber,
    },
  };
}
