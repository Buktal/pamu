/**
 * Read-only DOCX viewer powered by `docx-preview` with per-instance CSS class scoping,
 * container-width auto-fitting, 50%-200% zoom controls, and safe external link interception.
 */
import { AlertCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { EmptyState } from "@/components/EmptyState";
import { AppSpinner } from "@/components/Spinner";
import { ZoomControls } from "@/components/ZoomControls";
import {
  MAX_DOCX_ZOOM,
  MIN_DOCX_ZOOM,
  useDocxDocumentViewer,
} from "./useDocxDocumentViewer";

export interface DocxDocumentViewerProps {
  bytes: Uint8Array;
  fileName: string;
}

// Renders DOCX OOXML bytes into a per-instance scoped container with guarded links and zoom controls.
export default function DocxDocumentViewer({
  bytes,
  fileName,
}: DocxDocumentViewerProps) {
  const { t } = useTranslation();
  const viewer = useDocxDocumentViewer(bytes);
  const { metrics, zoom } = viewer;

  return (
    <div
      data-testid="docx-document-viewer"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {viewer.error ? (
        <EmptyState
          compact
          icon={
            <AlertCircle className="size-4 text-destructive-surface-foreground" />
          }
          title={t("documentPreview.loadErrorTitle")}
          description={viewer.error}
          className="min-h-0 flex-1"
        />
      ) : (
        <div className="flex h-10 shrink-0 items-center justify-end gap-1 border-b border-border-subtle bg-card px-3">
          <ZoomControls
            zoom={zoom}
            minZoom={MIN_DOCX_ZOOM}
            maxZoom={MAX_DOCX_ZOOM}
            onZoomOut={viewer.zoomOut}
            onZoomIn={viewer.zoomIn}
            onResetZoom={viewer.resetZoom}
          />
        </div>
      )}

      <section
        ref={viewer.viewportRef}
        aria-label={fileName}
        className={
          viewer.error
            ? "hidden"
            : "relative min-h-0 flex-1 overflow-auto bg-panel p-4"
        }
      >
        {viewer.loading && (
          <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
            <AppSpinner className="size-4" />
            <span>{t("documentPreview.loading")}</span>
          </div>
        )}
        <div ref={viewer.styleHostRef} className="hidden" />
        <div
          className="mx-auto shrink-0"
          style={
            metrics.baseWidth > 0
              ? {
                  width: Math.ceil(metrics.baseWidth * metrics.fitScale * zoom),
                  height:
                    metrics.baseHeight > 0
                      ? Math.ceil(metrics.baseHeight * metrics.fitScale * zoom)
                      : undefined,
                }
              : undefined
          }
        >
          <div
            style={{
              width: metrics.baseWidth > 0 ? metrics.baseWidth : undefined,
              transform: `scale(${metrics.fitScale * zoom})`,
              transformOrigin: "top left",
            }}
          >
            <div
              ref={viewer.bodyHostRef}
              data-docx-scope={viewer.scopeClassName}
              className="max-w-none"
            />
          </div>
        </div>
      </section>
    </div>
  );
}
