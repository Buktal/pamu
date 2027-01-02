/**
 * Body router for `WorkspaceFilePreviewPane`.
 * Displays loading, error, binary/oversized-image cards, raster images with live dimensions,
 * >8 MiB truncation banners, rendered Markdown, safe sandboxed SVG `<img>`, and `<CodeView>`.
 */
import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";
import type { CodeViewHandle } from "@pierre/diffs/react";
import {
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  FolderOpen,
  Info,
  RefreshCw,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  CodeView,
  type CodeViewDiffAnnotation,
  type CodeViewFileAnnotation,
} from "@/components/code-view";
import { DocumentPreviewSurface } from "@/components/document-preview";
import { EmptyState } from "@/components/EmptyState";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  MarkdownContent,
  MarkdownWorkspaceContext,
  type MarkdownWorkspaceContextValue,
  useMarkdownWorkspaceContext,
} from "@/components/markdown";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { SelectionActionFloatingBar } from "@/components/selection-bar";
import type { CodeReviewCommentTarget } from "@/lib/code-comments";
import { getParentRelativeDir } from "@/lib/executionRoot";
import { homeQuoteScope, useNavigationStore } from "@/state";
import {
  type ClassifiedFilePreview,
  formatFileByteSize,
  type PreviewViewMode,
  resolvePendingPreviewLineScroll,
  TRUNCATED_PREVIEW_PREFIX_BYTES,
} from "./filePreviewModel";
import type { WorkspaceFileEditState } from "./quickEditHelpers";
import { usePreviewSelectionActions } from "./usePreviewSelectionActions";
import { WorkspaceFileQuickEditor } from "./WorkspaceFileQuickEditor";
import { WorkspaceImagePreviewStage } from "./WorkspaceImagePreviewStage";

export interface WorkspaceFilePreviewBodyProps {
  fileName: string;
  loading: boolean;
  error: string | null;
  classified: ClassifiedFilePreview | null;
  viewMode: PreviewViewMode;
  wrapLines: boolean;
  editState?: WorkspaceFileEditState | null;
  targetLine?: { line: number; endLine?: number; nonce: number } | null;
  reviewComment?: CodeReviewCommentTarget | null;
  onDismissReviewComment?: () => void;
  fileAnnotations?: readonly LineAnnotation<CodeViewDiffAnnotation>[];
  renderFileAnnotation?: (
    annotation: LineAnnotation<CodeViewDiffAnnotation>,
  ) => ReactNode;
  commentSelectedLineRange?: { start: number; end: number } | null;
  enableLineComments?: boolean;
  onFileLineCommentTrigger?: (range: SelectedLineRange) => void;
  imageDimensions: { width: number; height: number } | null;
  onImageDimensionsChange: (dims: { width: number; height: number }) => void;
  onChangeDraft?: (content: string) => void;
  onSaveEdit?: () => void;
  onOverwriteEdit?: () => void;
  onDiscardAndReload?: () => void;
  onRequestCancelEdit?: () => void;
  onRevealInFileManager: () => void;
  onOpenExternal: () => void;
  onRetry: () => void;
}

// Wraps rendered Markdown previews with a file-scoped workspace context for relative link/image resolution.
function PreviewMarkdownContent({
  relativePath,
  content,
}: {
  relativePath: string;
  content: string;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const parentWorkspaceCtx = useMarkdownWorkspaceContext();
  const markdownPreviewCtx = useMemo<MarkdownWorkspaceContextValue | null>(
    () =>
      parentWorkspaceCtx
        ? {
            ...parentWorkspaceCtx,
            baseDir: getParentRelativeDir(relativePath),
          }
        : null,
    [parentWorkspaceCtx, relativePath],
  );
  const selectionBar = usePreviewSelectionActions(rootRef, relativePath);
  return (
    <div
      ref={rootRef}
      data-testid="workspace-file-preview-markdown"
      data-conversation-selectable="file"
      data-selection-source-path={relativePath}
      className="min-h-0 flex-1 overflow-y-auto px-5 py-4"
    >
      <MarkdownWorkspaceContext value={markdownPreviewCtx}>
        <MarkdownContent content={content} />
      </MarkdownWorkspaceContext>
      {selectionBar.activeThreadId ? (
        <SelectionActionFloatingBar
          selection={selectionBar.selection}
          onQuote={selectionBar.handleQuote}
          onAskInSideChat={selectionBar.handleAskInSideChat}
        />
      ) : (
        <SelectionActionFloatingBar
          selection={selectionBar.selection}
          onQuote={selectionBar.handleQuote}
        />
      )}
    </div>
  );
}

// Renders binary and oversized image/document fallback cards with external-open actions.
function PreviewFallbackCard({
  fileName,
  classified,
  onOpenExternal,
  onRevealInFileManager,
}: {
  fileName: string;
  classified: Extract<
    ClassifiedFilePreview,
    { kind: "binary" | "too_large_image" | "too_large_document" }
  >;
  onOpenExternal: () => void;
  onRevealInFileManager: () => void;
}) {
  const { t } = useTranslation();
  const description =
    classified.kind === "too_large_image"
      ? t("files.tooLargeImageDescription", {
          size: formatFileByteSize(classified.byteLength),
          limit: formatFileByteSize(classified.limitBytes),
        })
      : classified.kind === "too_large_document"
        ? t("files.tooLargeDocumentDescription", {
            size: formatFileByteSize(classified.byteLength),
            limit: formatFileByteSize(classified.limitBytes),
          })
        : t("files.binaryFileDescription", {
            size: formatFileByteSize(classified.byteLength),
            type:
              classified.mimeType ??
              classified.extension?.toUpperCase() ??
              t("files.binaryUnknownType"),
          });
  return (
    <div
      data-testid={`workspace-file-preview-${classified.kind}`}
      className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
    >
      <EmptyState
        compact
        icon={
          <WorkspaceFileIcon name={fileName} kind="file" className="size-5" />
        }
        title={<span className="wrap-break-word">{fileName}</span>}
        description={description}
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
        className="w-full max-w-sm flex-none"
      />
    </div>
  );
}

// Resolves the highlighted line range for `<CodeView type="file">`, prioritizing active comment selection.
function resolvePreviewSelectedLineRange(params: {
  commentSelectedLineRange: { start: number; end: number } | null;
  reviewComment: CodeReviewCommentTarget | null;
  targetLine: { line: number; endLine?: number; nonce: number } | null;
}): { start: number; end: number } | null {
  if (params.commentSelectedLineRange) return params.commentSelectedLineRange;
  if (params.reviewComment?.startLine) {
    return {
      start: params.reviewComment.startLine,
      end: params.reviewComment.endLine ?? params.reviewComment.startLine,
    };
  }
  if (params.targetLine) {
    return {
      start: params.targetLine.line,
      end: params.targetLine.endLine ?? params.targetLine.line,
    };
  }
  return null;
}

// Renders non-UTF-8 read-only encoding and >8 MiB truncation banners above text previews.
function PreviewReadOnlyBanners({
  encoding,
  truncated,
  byteLength,
  limitBytes,
  onOpenExternal,
}: {
  encoding: string | null;
  truncated: boolean;
  byteLength: number;
  limitBytes: number;
  onOpenExternal: () => void;
}) {
  const { t } = useTranslation();
  const openExternalButton = (
    <Button type="button" size="xs" variant="outline" onClick={onOpenExternal}>
      <ExternalLink />
      <span>{t("files.openExternal")}</span>
    </Button>
  );
  return (
    <>
      {encoding ? (
        <StatusAlert
          flush
          tone="info"
          icon={<Info />}
          data-testid="file-preview-non-utf8-banner"
          title={t("files.nonUtf8BannerTitle", { encoding })}
          description={t("files.nonUtf8BannerDescription", { encoding })}
          action={!truncated ? openExternalButton : undefined}
          className="shrink-0 border-b border-border-subtle"
        />
      ) : null}
      {truncated ? (
        <StatusAlert
          flush
          tone="warning"
          icon={<AlertTriangle />}
          title={t("files.truncatedBannerTitle")}
          description={t("files.truncatedBannerDescription", {
            size: formatFileByteSize(byteLength),
            limit: formatFileByteSize(limitBytes),
            prefix: formatFileByteSize(TRUNCATED_PREVIEW_PREFIX_BYTES),
          })}
          action={openExternalButton}
          className="shrink-0 border-b border-border-subtle"
        />
      ) : null}
    </>
  );
}

// Routes classified file preview states to the appropriate read-only viewer or fallback card.
export function WorkspaceFilePreviewBody({
  fileName,
  loading,
  error,
  classified,
  viewMode,
  wrapLines,
  editState = null,
  targetLine = null,
  reviewComment = null,
  onDismissReviewComment,
  fileAnnotations,
  renderFileAnnotation,
  commentSelectedLineRange = null,
  enableLineComments = false,
  onFileLineCommentTrigger,
  imageDimensions,
  onImageDimensionsChange,
  onChangeDraft,
  onSaveEdit,
  onOverwriteEdit,
  onDiscardAndReload,
  onRequestCancelEdit,
  onRevealInFileManager,
  onOpenExternal,
  onRetry,
}: WorkspaceFilePreviewBodyProps) {
  const { t } = useTranslation();
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const [codeViewerHandle, setCodeViewerHandle] = useState<CodeViewHandle<
    CodeViewFileAnnotation | undefined,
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

  if (
    classified.kind === "binary" ||
    classified.kind === "too_large_image" ||
    classified.kind === "too_large_document"
  ) {
    return (
      <PreviewFallbackCard
        fileName={fileName}
        classified={classified}
        onOpenExternal={onOpenExternal}
        onRevealInFileManager={onRevealInFileManager}
      />
    );
  }

  if (classified.kind === "document") {
    return (
      <DocumentPreviewSurface
        documentKind={classified.documentKind}
        fileName={fileName}
        relativePath={classified.relativePath}
        dataBase64={classified.dataBase64}
        targetScopeId={activeThreadId ?? homeQuoteScope(activeWorkspaceId)}
        onOpenExternal={onOpenExternal}
      />
    );
  }

  if (classified.kind === "image") {
    return (
      <WorkspaceImagePreviewStage
        kind="image"
        fileName={fileName}
        src={classified.dataUrl}
        mimeType={classified.mimeType}
        byteLength={classified.byteLength}
        imageDimensions={imageDimensions}
        onImageDimensionsChange={onImageDimensionsChange}
      />
    );
  }

  if (editState && !classified.truncated) {
    return (
      <WorkspaceFileQuickEditor
        relativePath={classified.relativePath}
        draftContent={editState.draftContent}
        wrapLines={wrapLines}
        saving={editState.saving}
        saveError={editState.saveError}
        hasConflict={editState.conflict}
        onChangeDraft={(content) => onChangeDraft?.(content)}
        onSave={() => onSaveEdit?.()}
        onOverwrite={() => onOverwriteEdit?.()}
        onDiscardAndReload={() => onDiscardAndReload?.()}
        onRequestCancel={() => onRequestCancelEdit?.()}
      />
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <PreviewReadOnlyBanners
        encoding={classified.encoding}
        truncated={classified.truncated}
        byteLength={classified.byteLength}
        limitBytes={classified.limitBytes}
        onOpenExternal={onOpenExternal}
      />

      {classified.kind === "markdown" && viewMode === "rendered" ? (
        <PreviewMarkdownContent
          relativePath={classified.relativePath}
          content={classified.content}
        />
      ) : classified.kind === "svg" &&
        viewMode === "rendered" &&
        classified.safeDataUrl ? (
        <WorkspaceImagePreviewStage
          kind="svg"
          fileName={fileName}
          src={classified.safeDataUrl}
          mimeType="image/svg+xml"
          byteLength={classified.byteLength}
        />
      ) : (
        <CodeView
          type="file"
          viewerRef={setCodeViewerHandle}
          path={classified.relativePath}
          content={classified.content}
          lineCount={classified.lineCount}
          wrapLines={wrapLines}
          showFileHeader={false}
          fileAnnotations={fileAnnotations}
          renderFileAnnotation={renderFileAnnotation}
          enableLineComments={enableLineComments}
          onFileLineCommentTrigger={onFileLineCommentTrigger}
          selectedLineRange={resolvePreviewSelectedLineRange({
            commentSelectedLineRange,
            reviewComment,
            targetLine,
          })}
          reviewAnnotation={
            reviewComment
              ? {
                  id: reviewComment.id,
                  lineNumber:
                    reviewComment.endLine ?? reviewComment.startLine ?? 1,
                  rangeLabel:
                    reviewComment.startLine &&
                    reviewComment.endLine &&
                    reviewComment.endLine !== reviewComment.startLine
                      ? t("files.reviewCommentLineRange", {
                          start: reviewComment.startLine,
                          end: reviewComment.endLine,
                        })
                      : reviewComment.startLine
                        ? t("files.reviewCommentLineSingle", {
                            line: reviewComment.startLine,
                          })
                        : t("files.reviewCommentFileLabel"),
                  title: reviewComment.title,
                  body: reviewComment.body,
                  priority: reviewComment.priority,
                  onDismiss: onDismissReviewComment,
                }
              : null
          }
        />
      )}
    </div>
  );
}
