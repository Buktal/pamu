/**
 * Renders Markdown images safely under strict CSP: external http(s) images stay domain-labeled
 * placeholder cards, inline safe & workspace-local images open in `ImageLightboxDialog`,
 * and SVG files render strictly via sandboxed base64 `<img>` data URIs.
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
const workspaceImageCache = new LRUCache<string, { dataUrl: string | null }>({
  max: MAX_WORKSPACE_IMAGE_CACHE,
});

// Returns the current cached workspace image entry count (used to verify bounded eviction).
export function getWorkspaceImageCacheSize(): number {
  return workspaceImageCache.size;
}

// Loads and LRU-caches a workspace-bounded local image or SVG data URI via `readWorkspaceFilePreview`.
export async function loadWorkspaceMarkdownImageDataUrl(
  ctx: MarkdownWorkspaceContextValue,
  relativePath: string,
): Promise<string | null> {
  const cacheKey = `${ctx.rootKey}::${relativePath}`;
  if (workspaceImageCache.has(cacheKey)) {
    return workspaceImageCache.get(cacheKey)?.dataUrl ?? null;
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
  workspaceImageCache.set(cacheKey, { dataUrl: resolved });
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

// Renders an interactive thumbnail image opening the shared zoomable lightbox on click.
function ZoomableInlineImage({
  src,
  alt,
  className,
  onOpenInSidePane,
}: {
  src: string;
  alt?: string;
  className?: string;
  onOpenInSidePane?: () => void;
}) {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  return (
    <>
      <Pressable
        type="button"
        aria-label={alt?.trim() || src}
        onClick={() => setLightboxOpen(true)}
        className="my-2 inline-block max-w-full cursor-zoom-in overflow-hidden rounded-xl border border-border bg-card align-middle transition-colors hover:border-border-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <img
          src={src}
          alt={alt ?? ""}
          loading="lazy"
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

// Hydrates a workspace-bounded local image or SVG lazily through `readWorkspaceFilePreview`.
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
    cacheKey ? (workspaceImageCache.get(cacheKey)?.dataUrl ?? null) : null,
  );
  const [failed, setFailed] = useState(() =>
    cacheKey
      ? workspaceImageCache.has(cacheKey) &&
        workspaceImageCache.get(cacheKey)?.dataUrl === null
      : false,
  );

  useEffect(() => {
    if (!workspaceCtx || !target || !cacheKey) return;
    if (workspaceImageCache.has(cacheKey)) {
      const cached = workspaceImageCache.get(cacheKey)?.dataUrl ?? null;
      setDataUrl(cached);
      setFailed(cached === null);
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
  }, [cacheKey, target, workspaceCtx]);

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

// Renders safe inline images, workspace-local images, external placeholder cards, or blocked badges.
export function MarkdownExternalImageCard({
  src,
  alt,
  className,
}: MarkdownExternalImageCardProps) {
  const { t } = useTranslation();
  const [copied, copyText] = useCopyFeedback();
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

  const label = alt?.trim() || t("markdown.externalImageFallbackTitle");
  const copyLabel = copied ? t("markdown.copied") : t("markdown.copyLink");

  return (
    <span
      data-markdown-external-image=""
      data-image-host={classified.hostLabel}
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
            {t("markdown.externalImageHint", { host: classified.hostLabel })}
          </span>
        </span>
      </span>

      <span className="flex shrink-0 items-center gap-1">
        <MarkdownCopyIconButton
          copied={copied}
          label={copyLabel}
          onClick={() => void copyText(classified.url)}
        />

        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() =>
            void openExternalUrl(classified.url).catch((error) => {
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
