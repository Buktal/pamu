/**
 * Body router for `WorkspaceFilePreviewPane`.
 * Displays loading, error, binary/oversized-image cards, raster images with live dimensions,
 * >8 MiB truncation banners, rendered Markdown, safe sandboxed SVG `<img>`, and `<CodeView>`.
 */
import type { CodeViewHandle } from "@pierre/diffs/react";
import {
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  FolderOpen,
  RefreshCw,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { CodeView } from "@/components/code-view";
import { EmptyState } from "@/components/EmptyState";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { MarkdownContent } from "@/components/markdown";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import {
  type ClassifiedFilePreview,
  formatFileByteSize,
  type PreviewViewMode,
  resolvePendingPreviewLineScroll,
} from "./filePreviewModel";

export interface WorkspaceFilePreviewBodyProps {
  fileName: string;
  loading: boolean;
  error: string | null;
  classified: ClassifiedFilePreview | null;
  viewMode: PreviewViewMode;
  wrapLines: boolean;
  targetLine?: { line: number; nonce: number } | null;
  imageDimensions: { width: number; height: number } | null;
  onImageDimensionsChange: (dims: { width: number; height: number }) => void;
  onRevealInFileManager: () => void;
  onOpenExternal: () => void;
  onRetry: () => void;
}

// Routes classified file preview states to the appropriate read-only viewer or fallback card.
export function WorkspaceFilePreviewBody({
  fileName,
  loading,
  error,
  classified,
  viewMode,
  wrapLines,
  targetLine = null,
  imageDimensions,
  onImageDimensionsChange,
  onRevealInFileManager,
  onOpenExternal,
  onRetry,
}: WorkspaceFilePreviewBodyProps) {
  const { t } = useTranslation();
  const [codeViewerHandle, setCodeViewerHandle] = useState<CodeViewHandle<
    undefined,
    undefined
  > | null>(null);
  const lastAppliedScrollKeyRef = useRef<string | null>(null);
  const codeTargetPath =
    !loading &&
    !error &&
    classified !== null &&
    (classified.kind === "code" ||
      (classified.kind === "markdown" && viewMode !== "rendered") ||
      (classified.kind === "svg" &&
        (viewMode !== "rendered" || !classified.safeDataUrl)))
      ? classified.relativePath
      : null;

  const targetLineNumber = targetLine?.line ?? null;
  const targetLineNonce = targetLine?.nonce ?? null;

  // Scrolls the active CodeView instance to a requested grep match line even if worker pool init was cold.
  useEffect(() => {
    const { nextAppliedScrollKey, scrollTarget } =
      resolvePendingPreviewLineScroll({
        codeTargetPath,
        targetLineNumber,
        targetLineNonce,
        viewerReady: codeViewerHandle !== null,
        lastAppliedScrollKey: lastAppliedScrollKeyRef.current,
      });
    lastAppliedScrollKeyRef.current = nextAppliedScrollKey;
    if (!scrollTarget || !codeViewerHandle) {
      return;
    }
    codeViewerHandle.scrollTo({
      type: "line",
      id: scrollTarget.id,
      lineNumber: scrollTarget.lineNumber,
      align: "center",
      behavior: "instant",
    });
  }, [codeTargetPath, codeViewerHandle, targetLineNonce, targetLineNumber]);

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <AppSpinner className="size-4" />
        <span>{t("files.loadingPreview")}</span>
      </div>
    );
  }

  if (error) {
    return (
      <EmptyState
        compact
        icon={
          <AlertCircle className="size-4 text-destructive-surface-foreground" />
        }
        title={t("files.previewErrorTitle")}
        description={error}
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              <RefreshCw />
              <span>{t("files.retry")}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onRevealInFileManager}
            >
              <FolderOpen />
              <span>{t("files.revealInFileManager")}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onOpenExternal}
            >
              <ExternalLink />
              <span>{t("files.openExternal")}</span>
            </Button>
          </div>
        }
        className="min-h-0 flex-1"
      />
    );
  }

  if (!classified) {
    return null;
  }

  if (classified.kind === "binary" || classified.kind === "too_large_image") {
    return (
      <div
        data-testid={`workspace-file-preview-${classified.kind}`}
        className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
      >
        <EmptyState
          icon={
            <WorkspaceFileIcon name={fileName} kind="file" className="size-5" />
          }
          title={<span className="break-words">{fileName}</span>}
          description={
            classified.kind === "too_large_image"
              ? t("files.tooLargeImageDescription", {
                  size: formatFileByteSize(classified.byteLength),
                  limit: formatFileByteSize(classified.limitBytes),
                })
              : t("files.binaryFileDescription", {
                  size: formatFileByteSize(classified.byteLength),
                  type:
                    classified.mimeType ??
                    classified.extension?.toUpperCase() ??
                    t("files.binaryUnknownType"),
                })
          }
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onOpenExternal}
              >
                <ExternalLink />
                <span>{t("files.openExternal")}</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onRevealInFileManager}
              >
                <FolderOpen />
                <span>{t("files.revealInFileManager")}</span>
              </Button>
            </div>
          }
          className="w-full max-w-sm flex-none rounded-xl border border-border-subtle bg-panel p-6"
        />
      </div>
    );
  }

  if (classified.kind === "image") {
    return (
      <div
        data-testid="workspace-file-preview-image"
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-panel p-6">
          <img
            src={classified.dataUrl}
            alt={fileName}
            onLoad={(event) => {
              const img = event.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                onImageDimensionsChange({
                  width: img.naturalWidth,
                  height: img.naturalHeight,
                });
              }
            }}
            className="max-h-full max-w-full rounded-lg border border-border-subtle object-contain"
          />
        </div>
        <footer className="flex h-8 shrink-0 items-center justify-between border-t border-border-subtle px-3 font-mono text-xs text-muted-foreground">
          <span>{classified.mimeType}</span>
          <div className="flex items-center gap-3">
            {imageDimensions && (
              <span>
                {imageDimensions.width} × {imageDimensions.height}
              </span>
            )}
            <span>{formatFileByteSize(classified.byteLength)}</span>
          </div>
        </footer>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {classified.truncated ? (
        <div className="shrink-0 border-b border-border-subtle px-3 py-2">
          <StatusAlert
            tone="warning"
            icon={<AlertTriangle />}
            title={t("files.truncatedBannerTitle")}
            description={t("files.truncatedBannerDescription", {
              size: formatFileByteSize(classified.byteLength),
              limit: formatFileByteSize(classified.limitBytes),
            })}
            action={
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={onOpenExternal}
              >
                <ExternalLink />
                <span>{t("files.openExternal")}</span>
              </Button>
            }
          />
        </div>
      ) : null}

      {classified.kind === "markdown" && viewMode === "rendered" ? (
        <div
          data-testid="workspace-file-preview-markdown"
          className="min-h-0 flex-1 overflow-y-auto px-5 py-4 [scrollbar-gutter:stable]"
        >
          <MarkdownContent content={classified.content} />
        </div>
      ) : classified.kind === "svg" &&
        viewMode === "rendered" &&
        classified.safeDataUrl ? (
        <div
          data-testid="workspace-file-preview-svg"
          className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-panel p-6"
        >
          {/* Security: always render SVG via sandboxed <img> base64 data URI, never inline DOM/HTML. */}
          <img
            src={classified.safeDataUrl}
            alt={fileName}
            className="max-h-full max-w-full rounded-lg border border-border-subtle bg-card p-4 object-contain"
          />
        </div>
      ) : (
        <CodeView
          type="file"
          viewerRef={setCodeViewerHandle}
          path={classified.relativePath}
          content={classified.content}
          lineCount={classified.lineCount}
          wrapLines={wrapLines}
          showFileHeader={false}
        />
      )}
    </div>
  );
}
