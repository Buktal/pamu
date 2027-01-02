/**
 * Renders Markdown images safely under strict CSP: `https://` images render inline with
 * `no-referrer`, lazy loading, lightbox zoom, and fallback link cards on load error;
 * plaintext `http://` images stay domain-labeled link cards; workspace-local images load on demand
 * with file-change cache invalidation (never caching failures) and sandboxed SVG data URIs.
 */

import { cn } from "cn";
import { LRUCache } from "lru-cache";
import { ExternalLink, Image as ImageIcon, ImageOff } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { readWorkspaceFilePreview } from "@/agent/workspaceClient";
import { Button, Pressable } from "@/components/Button";
import { ImageLightboxDialog } from "@/components/image-preview";
import { AppSpinner } from "@/components/Spinner";
import { useCopyFeedback } from "@/lib/clipboard";
import { getParentRelativeDir } from "@/lib/executionRoot";
import { encodeUtf8ToBase64 } from "@/lib/format";
import {
  resolveWorkspaceMarkdownTarget,
  type WorkspaceMarkdownTarget,
} from "@/lib/markdown-links";
import { appToast } from "@/state";
import {
  type MarkdownWorkspaceContextValue,
  openWorkspaceLinkTarget,
  useMarkdownWorkspaceContext,
} from "./links";
import { MarkdownCopyIconButton } from "./MarkdownCopyIconButton";
import { classifyMarkdownImageSource } from "./markdownSafety";

export const MAX_WORKSPACE_IMAGE_CACHE = 64;
const workspaceImageCache = new LRUCache<string, string>({
  max: MAX_WORKSPACE_IMAGE_CACHE,
});

interface WorkspaceImageInvalidationEvent {
  rootKey: string | null;
  relativeDirs: ReadonlySet<string> | null;
}

type WorkspaceImageCacheListener = (
  event: WorkspaceImageInvalidationEvent,
) => void;

const workspaceImageCacheListeners = new Set<WorkspaceImageCacheListener>();

// Normalizes a workspace-relative directory or path for scoped invalidation matching.
function normalizeInvalidationDir(dir: string): string {
  return dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

// Returns whether a scoped invalidation event affects an image at `(rootKey, relativePath)`.
function doesImageInvalidationAffect(
  event: WorkspaceImageInvalidationEvent,
  rootKey: string,
  relativePath: string,
): boolean {
  if (event.rootKey === null) return true;
  if (event.rootKey !== rootKey) return false;
  if (event.relativeDirs === null) return true;
  const parentDir = getParentRelativeDir(relativePath);
  return (
    event.relativeDirs.has(parentDir) || event.relativeDirs.has(relativePath)
  );
}

// Notifies mounted local image components of a scoped or global cache invalidation.
function notifyWorkspaceImageCacheListeners(
  event: WorkspaceImageInvalidationEvent,
): void {
  for (const listener of workspaceImageCacheListeners) {
    listener(event);
  }
}

// Returns the current cached workspace image entry count (used to verify bounded eviction).
export function getWorkspaceImageCacheSize(): number {
  return workspaceImageCache.size;
}

// Clears all cached local workspace Markdown images and notifies mounted local image views.
export function clearWorkspaceMarkdownImageCache(): void {
  workspaceImageCache.clear();
  notifyWorkspaceImageCacheListeners({ rootKey: null, relativeDirs: null });
}

// Invalidates cached local Markdown images under `rootKey` (all entries or matching parent dirs/paths).
export function invalidateWorkspaceMarkdownImages(
  rootKey: string,
  relativeDirs?: readonly string[] | null,
): void {
  if (relativeDirs && relativeDirs.length === 0) return;
  const prefix = `${rootKey}::`;
  const dirSet = relativeDirs
    ? new Set(relativeDirs.map(normalizeInvalidationDir))
    : null;
  for (const key of [...workspaceImageCache.keys()]) {
    if (!key.startsWith(prefix)) continue;
    const relPath = key.slice(prefix.length);
    if (!dirSet) {
      workspaceImageCache.delete(key);
      continue;
    }
    const parentDir = getParentRelativeDir(relPath);
    if (dirSet.has(parentDir) || dirSet.has(relPath)) {
      workspaceImageCache.delete(key);
    }
  }
  notifyWorkspaceImageCacheListeners({ rootKey, relativeDirs: dirSet });
}

// Loads and LRU-caches a workspace-bounded local image or SVG data URI without caching failures.
export async function loadWorkspaceMarkdownImageDataUrl(
  ctx: MarkdownWorkspaceContextValue,
  relativePath: string,
): Promise<string | null> {
  const cacheKey = `${ctx.rootKey}::${relativePath}`;
  const cached = workspaceImageCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  let resolved: string | null = null;
  try {
    const preview = await readWorkspaceFilePreview({
      workspaceId: ctx.workspaceId,
      worktreePath: ctx.worktreePath,
      relativePath,
    });
    if (preview.kind === "image") {
      resolved = `data:${preview.mimeType};base64,${preview.dataBase64}`;
    } else if (
      preview.kind === "text" &&
      !preview.truncated &&
      relativePath.toLowerCase().endsWith(".svg")
    ) {
      resolved = `data:image/svg+xml;base64,${encodeUtf8ToBase64(preview.content)}`;
    }
  } catch {
    resolved = null;
  }
  if (resolved !== null) {
    workspaceImageCache.set(cacheKey, resolved);
  }
  return resolved;
}

// Renders a blocked or missing local image placeholder pill without triggering network or filesystem access.
function BlockedImageBadge({
  alt,
  reason = "blocked",
}: {
  alt?: string;
  reason?: "blocked" | "missing-local";
}) {
  const { t } = useTranslation();
  const fallback =
    reason === "missing-local"
      ? t("markdown.missingLocalImageLabel")
      : t("markdown.blockedImageLabel");
  return (
    <span
      data-markdown-blocked-image=""
      data-image-reason={reason}
      className="my-1 inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-2.5 py-1 text-xs text-muted-foreground"
    >
      <ImageOff className="size-3.5 shrink-0" />
      <span>{alt?.trim() || fallback}</span>
    </span>
  );
}

// Renders a domain-labeled external image link card used for plaintext `http://` or failed `https://` loads.
function ExternalImageLinkCard({
  url,
  hostLabel,
  alt,
  className,
  loadFailed = false,
}: {
  url: string;
  hostLabel: string;
  alt?: string;
  className?: string;
  loadFailed?: boolean;
}) {
  const { t } = useTranslation();
  const [copied, copyText] = useCopyFeedback();
  const label = alt?.trim() || t("markdown.externalImageFallbackTitle");
  const copyLabel = copied ? t("markdown.copied") : t("markdown.copyLink");
  const hintKey = loadFailed
    ? "markdown.externalImageLoadFailedHint"
    : "markdown.externalImageHint";

  return (
    <span
      data-markdown-external-image=""
      data-image-host={hostLabel}
      data-image-fallback={loadFailed ? "load-error" : undefined}
      className={cn(
        "my-2 flex w-full max-w-xl items-center justify-between gap-3 rounded-xl border border-border bg-panel px-3.5 py-2.5 text-left",
        className,
      )}
    >
      <span className="flex min-w-0 items-center gap-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface text-muted-foreground">
          <ImageIcon className="size-4" />
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-sm font-medium text-foreground">
            {label}
          </span>
          <span className="truncate text-xs text-muted-foreground">
            {t(hintKey, { host: hostLabel })}
          </span>
        </span>
      </span>

      <span className="flex shrink-0 items-center gap-1">
        <MarkdownCopyIconButton
          copied={copied}
          label={copyLabel}
          onClick={() => void copyText(url)}
        />

        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() =>
            void openExternalUrl(url).catch((error) => {
              appToast.errorFromUnknown(error, "errors.openExternalUrlFailed");
            })
          }
          className="gap-1 text-xs"
        >
          <ExternalLink className="size-3" />
          <span>{t("markdown.openExternalImage")}</span>
        </Button>
      </span>
    </span>
  );
}

// Renders an interactive thumbnail image opening the shared zoomable lightbox on click.
function ZoomableInlineImage({
  src,
  alt,
  className,
  onOpenInSidePane,
  onError,
  dataExternalHost,
}: {
  src: string;
  alt?: string;
  className?: string;
  onOpenInSidePane?: () => void;
  onError?: () => void;
  dataExternalHost?: string;
}) {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  return (
    <>
      <Pressable
        type="button"
        aria-label={alt?.trim() || src}
        data-markdown-inline-image=""
        data-image-host={dataExternalHost}
        onClick={() => setLightboxOpen(true)}
        className="my-2 inline-block max-w-full cursor-zoom-in overflow-hidden rounded-xl border border-border bg-card align-middle transition-colors hover:border-border-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <img
          src={src}
          alt={alt ?? ""}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={onError}
          className={cn("block max-h-80 max-w-full object-contain", className)}
        />
      </Pressable>
      <ImageLightboxDialog
        open={lightboxOpen}
        onOpenChange={setLightboxOpen}
        src={src}
        title={alt}
        onOpenInSidePane={onOpenInSidePane}
      />
    </>
  );
}

// Renders an `https://` image inline with `no-referrer` and lazy loading, falling back to a link card on error.
function ExternalHttpsImage({
  url,
  hostLabel,
  alt,
  className,
}: {
  url: string;
  hostLabel: string;
  alt?: string;
  className?: string;
}) {
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    void url;
    setLoadFailed(false);
  }, [url]);

  if (loadFailed) {
    return (
      <ExternalImageLinkCard
        url={url}
        hostLabel={hostLabel}
        alt={alt}
        className={className}
        loadFailed
      />
    );
  }

  return (
    <ZoomableInlineImage
      src={url}
      alt={alt}
      className={className}
      dataExternalHost={hostLabel}
      onError={() => setLoadFailed(true)}
    />
  );
}

// Hydrates a workspace-bounded local image or SVG lazily and refreshes when workspace files change.
function WorkspaceLocalImage({
  rawPath,
  alt,
  className,
}: {
  rawPath: string;
  alt?: string;
  className?: string;
}) {
  const workspaceCtx = useMarkdownWorkspaceContext();
  const [retryRevision, setRetryRevision] = useState(0);
  const target = useMemo<WorkspaceMarkdownTarget | null>(
    () =>
      workspaceCtx
        ? resolveWorkspaceMarkdownTarget(
            rawPath,
            workspaceCtx.executionPath,
            workspaceCtx.baseDir,
          )
        : null,
    [rawPath, workspaceCtx],
  );
  const cacheKey =
    workspaceCtx && target
      ? `${workspaceCtx.rootKey}::${target.relativePath}`
      : null;

  const [dataUrl, setDataUrl] = useState<string | null>(() =>
    cacheKey ? (workspaceImageCache.get(cacheKey) ?? null) : null,
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!workspaceCtx || !target) return;
    const listener: WorkspaceImageCacheListener = (event) => {
      if (
        doesImageInvalidationAffect(
          event,
          workspaceCtx.rootKey,
          target.relativePath,
        )
      ) {
        setRetryRevision((rev) => rev + 1);
      }
    };
    workspaceImageCacheListeners.add(listener);
    return () => {
      workspaceImageCacheListeners.delete(listener);
    };
  }, [target, workspaceCtx]);

  useEffect(() => {
    void retryRevision;
    if (!workspaceCtx || !target || !cacheKey) return;
    const cached = workspaceImageCache.get(cacheKey);
    if (cached !== undefined) {
      setDataUrl(cached);
      setFailed(false);
      return;
    }
    let active = true;
    void loadWorkspaceMarkdownImageDataUrl(
      workspaceCtx,
      target.relativePath,
    ).then((resolved) => {
      if (active) {
        setDataUrl(resolved);
        setFailed(resolved === null);
      }
    });
    return () => {
      active = false;
    };
  }, [cacheKey, retryRevision, target, workspaceCtx]);

  if (!workspaceCtx || !target || failed) {
    return <BlockedImageBadge alt={alt} reason="missing-local" />;
  }
  if (!dataUrl) {
    return (
      <span
        data-markdown-local-image-loading=""
        className="my-1 inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-2.5 py-1 text-xs text-muted-foreground"
      >
        <AppSpinner className="size-3.5 shrink-0" />
        <span>{alt?.trim() || target.basename}</span>
      </span>
    );
  }
  return (
    <ZoomableInlineImage
      src={dataUrl}
      alt={alt || target.basename}
      className={className}
      onOpenInSidePane={() =>
        void openWorkspaceLinkTarget(workspaceCtx, target)
      }
    />
  );
}

interface MarkdownExternalImageCardProps {
  src?: string;
  alt?: string;
  className?: string;
}

// Renders safe inline images, https images with fallback cards, workspace-local images, http cards, or blocked badges.
export function MarkdownExternalImageCard({
  src,
  alt,
  className,
}: MarkdownExternalImageCardProps) {
  const classified = classifyMarkdownImageSource(src);

  if (classified.kind === "inline-safe") {
    return (
      <ZoomableInlineImage
        src={classified.url}
        alt={alt}
        className={className}
      />
    );
  }

  if (classified.kind === "external-https") {
    return (
      <ExternalHttpsImage
        url={classified.url}
        hostLabel={classified.hostLabel}
        alt={alt}
        className={className}
      />
    );
  }

  if (classified.kind === "workspace-local") {
    return (
      <WorkspaceLocalImage
        rawPath={classified.rawPath}
        alt={alt}
        className={className}
      />
    );
  }

  if (classified.kind === "blocked") {
    return <BlockedImageBadge alt={alt} />;
  }

  return (
    <ExternalImageLinkCard
      url={classified.url}
      hostLabel={classified.hostLabel}
      alt={alt}
      className={className}
    />
  );
}
