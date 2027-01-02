/**
 * Pure document preview classification, base64-to-bytes decoding, safe external link guarding,
 * container-fit scaling, and byte-bounded LRU attachment preview caching.
 * Mirrors supported MIME/extension mappings in `core/runtime/src/workspace_files/preview.rs`
 * and `core/runtime/src/attachments/manager.rs`.
 */
import type { WorkspaceDocumentPreviewKind } from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import { getAttachmentPreview } from "@/agent/client";
import { openExternalUrl } from "@/agent/shell";
import { extractPathBasename } from "@/lib/executionRoot";

export type DocumentPreviewKind = WorkspaceDocumentPreviewKind;

const DOCUMENT_MIME_MAP: Readonly<Record<string, DocumentPreviewKind>> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel.sheet.macroenabled.12": "xlsx",
  "application/vnd.ms-excel": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "pptx",
};

const DOCUMENT_EXTENSION_MAP: Readonly<Record<string, DocumentPreviewKind>> = {
  pdf: "pdf",
  docx: "docx",
  xlsx: "xlsx",
  xlsm: "xlsx",
  xls: "xlsx",
  pptx: "pptx",
};

const ALLOWED_EXTERNAL_SCHEMES = new Set(["http:", "https:", "mailto:"]);
const MAX_DOCUMENT_ATTACHMENT_CACHE_ENTRIES = 16;
const MAX_DOCUMENT_ATTACHMENT_CACHE_BYTES = 64 * 1024 * 1024;

const attachmentDocumentCache = new LRUCache<string, { url: string | null }>({
  max: MAX_DOCUMENT_ATTACHMENT_CACHE_ENTRIES,
  maxSize: MAX_DOCUMENT_ATTACHMENT_CACHE_BYTES,
  sizeCalculation: (entry) => (entry.url ? Math.max(1, entry.url.length) : 1),
});

// Detects whether a file name or MIME type maps to one of the built-in read-only document viewers.
export function detectDocumentPreviewKind(
  fileName: string,
  mimeType?: string | null,
): DocumentPreviewKind | null {
  const normalizedMime = mimeType?.trim().toLowerCase().split(";")[0] ?? "";
  if (normalizedMime in DOCUMENT_MIME_MAP) {
    return DOCUMENT_MIME_MAP[normalizedMime] ?? null;
  }
  const base = extractPathBasename(fileName);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return DOCUMENT_EXTENSION_MAP[ext] ?? null;
}

// Decodes a base64 payload (raw or `data:...;base64,...` URL) into an owned `Uint8Array`.
export function decodeBase64ToBytes(rawInput: string): Uint8Array {
  const commaIndex = rawInput.startsWith("data:") ? rawInput.indexOf(",") : -1;
  const base64 =
    commaIndex >= 0 ? rawInput.slice(commaIndex + 1) : rawInput.trim();
  const normalized = base64.replace(/\s+/g, "");
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// Builds reference-sensitive ErrorBoundary reset keys so equal-length byte edits still recover.
export function buildDocumentPreviewResetKeys(
  documentKind: DocumentPreviewKind,
  identity: string,
  bytes: Uint8Array,
): readonly [DocumentPreviewKind, string, Uint8Array] {
  return [documentKind, identity, bytes];
}

// Derives a valid CSS class prefix scoped to one mounted DOCX viewer instance.
export function buildDocxScopeClassName(instanceId: string): string {
  const sanitized = instanceId.replace(/[^a-zA-Z0-9_-]/g, "");
  return `pamu-docx-${sanitized || "instance"}`;
}

// Returns a freshly copied byte buffer safe to transfer to a worker without detaching caller buffers.
export function cloneBytesForWorker(bytes: Uint8Array): Uint8Array {
  return bytes.slice();
}

// Copies a `Uint8Array` into a standalone `ArrayBuffer` for APIs that require `ArrayBuffer`.
export function cloneBytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

// Validates an external link inside rendered Office/PDF DOM and returns a safe URL string or null.
export function sanitizeDocumentExternalHref(
  rawHref: string | null | undefined,
): string | null {
  const trimmed = rawHref?.trim() ?? "";
  if (!trimmed || trimmed.startsWith("#")) return null;
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_EXTERNAL_SCHEMES.has(parsed.protocol)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

// Intercepts anchor clicks inside rendered document DOM so only safe http(s)/mailto links open externally.
export function installDocumentLinkGuard(
  container: HTMLElement,
  onOpenExternal: (url: string) => void = (url) => {
    void openExternalUrl(url);
  },
): () => void {
  const handleClick = (event: MouseEvent) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest("a[href]");
    if (!anchor) return;
    const rawHref = anchor.getAttribute("href");
    if (rawHref?.startsWith("#")) return;
    event.preventDefault();
    event.stopPropagation();
    const safeUrl = sanitizeDocumentExternalHref(rawHref);
    if (safeUrl) onOpenExternal(safeUrl);
  };
  container.addEventListener("click", handleClick, true);
  return () => container.removeEventListener("click", handleClick, true);
}

// Computes a bounded scale ratio that fits `contentWidth` inside `containerWidth` with padding.
export function computeContainerFitScale(
  containerWidth: number,
  contentWidth: number,
  paddingPx = 32,
  minScale = 0.25,
  maxScale = 2,
): number {
  if (
    !Number.isFinite(containerWidth) ||
    !Number.isFinite(contentWidth) ||
    containerWidth <= 0 ||
    contentWidth <= 0
  ) {
    return 1;
  }
  const available = Math.max(64, containerWidth - paddingPx);
  const raw = available / contentWidth;
  return Math.min(maxScale, Math.max(minScale, raw));
}

// Fetches and caches a base64 `data:` URL for a staged or claimed attachment document within a 16-entry LRU.
export async function loadAttachmentDocumentDataUrl(params: {
  threadId: string | null;
  attachmentId: string;
}): Promise<string | null> {
  const cacheKey = `${params.threadId ?? "staged"}:${params.attachmentId}`;
  if (attachmentDocumentCache.has(cacheKey)) {
    return attachmentDocumentCache.get(cacheKey)?.url ?? null;
  }
  const dataUrl = await getAttachmentPreview({
    threadId: params.threadId,
    attachmentId: params.attachmentId,
  });
  attachmentDocumentCache.set(cacheKey, { url: dataUrl });
  return dataUrl;
}

// Clears the bounded LRU cache of fetched attachment document data URLs.
export function clearDocumentAttachmentPreviewCache(): void {
  attachmentDocumentCache.clear();
}
