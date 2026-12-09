/**
 * Body router for `WorkspaceFilePreviewPane`.
 * Displays loading, error, binary/oversized-image cards, raster images with live dimensions,
 * >8 MiB truncation banners, rendered Markdown, safe sandboxed SVG `<img>`, and `<CodeView>`.
 */
import {
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  FileX2,
  FolderOpen,
  RefreshCw,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { CodeView } from "@/components/code-view";
import { EmptyState } from "@/components/EmptyState";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { MarkdownContent } from "@/components/markdown";
import { StatusAlert } from "@/components/StatusAlert";
import { Spinner } from "@/components/ui/spinner";
import type { FileTabPathChangeState } from "../file-editor/fileEditorModel";
import { WorkspaceFileOverEditLimitBanner } from "../file-editor/WorkspaceFileEditorBanners";
import {
  type ClassifiedFilePreview,
  formatFileByteSize,
  type PreviewViewMode,
} from "./filePreviewModel";

export interface WorkspaceFilePreviewBodyProps {
  fileName: string;
  loading: boolean;
  error: string | null;
  missingOnDisk?: FileTabPathChangeState | null;
  overEditLimitReadOnly?: boolean;
  classified: ClassifiedFilePreview | null;
  viewMode: PreviewViewMode;
  wrapLines: boolean;
  imageDimensions: { width: number; height: number } | null;
  onImageDimensionsChange: (dims: { width: number; height: number }) => void;
  onRevealInFileManager: () => void;
  onOpenExternal: () => void;
  onRetryMissing?: () => void;
  onCloseTab?: () => void;
}

// Routes classified file preview states to the appropriate read-only viewer or fallback card.
export function WorkspaceFilePreviewBody({
  fileName,
  loading,
  error,
  missingOnDisk,
  overEditLimitReadOnly = false,
  classified,
  viewMode,
  wrapLines,
  imageDimensions,
  onImageDimensionsChange,
  onRevealInFileManager,
  onOpenExternal,
  onRetryMissing,
  onCloseTab,
}: WorkspaceFilePreviewBodyProps) {
  const { t } = useTranslation();

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-ui-sm text-muted-foreground">
        <Spinner className="size-4" />
        <span>{t("files.loadingPreview")}</span>
      </div>
    );
  }

  if (missingOnDisk) {
    const isDir = missingOnDisk.reason === "replaced_by_directory";
    return (
      <div
        data-testid="workspace-file-preview-missing"
        className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
      >
        <EmptyState
          compact
          icon={<FileX2 className="size-4 text-warning" />}
          title={
            isDir
              ? t("files.pathChangedCleanDirectoryTitle")
              : t("files.pathChangedCleanDeletedTitle")
          }
          description={
            isDir
              ? t("files.pathChangedCleanDirectoryDescription")
              : t("files.pathChangedCleanDeletedDescription")
          }
          action={
            onCloseTab || onRetryMissing ? (
              <div className="flex flex-wrap items-center justify-center gap-2">
                {onCloseTab && (
                  <Button
                    type="button"
                    size="sm"
                    data-testid="workspace-file-missing-close-tab"
                    onClick={onCloseTab}
                  >
                    <X />
                    <span>{t("files.pathChangedCloseTab")}</span>
                  </Button>
                )}
                {onRetryMissing && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="workspace-file-missing-retry"
                    onClick={onRetryMissing}
                  >
                    <RefreshCw />
                    <span>{t("files.retry")}</span>
                  </Button>
                )}
              </div>
            ) : undefined
          }
          className="w-full max-w-sm flex-none rounded-xl border border-border-subtle bg-panel p-6"
        />
      </div>
    );
  }

  if (error) {
    return (
      <EmptyState
        compact
        icon={<AlertCircle className="size-4 text-destructive" />}
        title={t("files.previewErrorTitle")}
        description={error}
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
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
          title={<span className="break-all">{fileName}</span>}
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
              <Button type="button" size="sm" onClick={onOpenExternal}>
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
        <footer className="flex h-8 shrink-0 items-center justify-between border-t border-border-subtle px-3 font-mono text-ui-xs text-muted-foreground">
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
                className="border-warning bg-card"
              >
                <ExternalLink />
                <span>{t("files.openExternal")}</span>
              </Button>
            }
          />
        </div>
      ) : overEditLimitReadOnly ? (
        <WorkspaceFileOverEditLimitBanner
          byteLength={classified.byteLength}
          onOpenExternal={onOpenExternal}
        />
      ) : null}

      {classified.kind === "markdown" && viewMode === "rendered" ? (
        <div
          data-testid="workspace-file-preview-markdown"
          className="min-h-0 flex-1 overflow-y-auto px-5 py-4"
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
