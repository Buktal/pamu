/**
 * Read-only DOCX viewer powered by `docx-preview` with container-width auto-fitting,
 * 50%-200% zoom controls, and safe external link interception.
 */
import { renderAsync } from "docx-preview";
import { AlertCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { EmptyState } from "@/components/EmptyState";
import { AppSpinner } from "@/components/Spinner";
import { ZoomControls } from "@/components/ZoomControls";
import {
  cloneBytesToArrayBuffer,
  computeContainerFitScale,
  installDocumentLinkGuard,
} from "./documentPreviewModel";

const MIN_DOCX_ZOOM = 0.5;
const MAX_DOCX_ZOOM = 2.0;
const DOCX_ZOOM_STEP = 0.25;

export interface DocxDocumentViewerProps {
  bytes: Uint8Array;
  fileName: string;
}

interface DocxMetrics {
  fitScale: number;
  baseWidth: number;
  baseHeight: number;
}

// Measures the rendered DOCX container and computes a bounded fit-to-width scale factor plus natural box size.
function measureDocxMetrics(
  viewport: HTMLElement | null,
  host: HTMLElement | null,
): DocxMetrics | null {
  const page = host?.querySelector<HTMLElement>(".pamu-docx");
  if (!viewport || !page || page.scrollWidth <= 0) return null;
  const fitScale = computeContainerFitScale(
    viewport.clientWidth,
    page.scrollWidth,
    32,
    0.3,
    1,
  );
  return {
    fitScale,
    baseWidth: page.scrollWidth,
    baseHeight: page.scrollHeight,
  };
}

// Renders DOCX OOXML bytes into an isolated container with guarded links and scaled viewport fitting.
export default function DocxDocumentViewer({
  bytes,
  fileName,
}: DocxDocumentViewerProps) {
  const { t } = useTranslation();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const bodyHostRef = useRef<HTMLDivElement | null>(null);
  const styleHostRef = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [metrics, setMetrics] = useState<DocxMetrics>({
    fitScale: 1,
    baseWidth: 0,
    baseHeight: 0,
  });

  useEffect(() => {
    const bodyHost = bodyHostRef.current;
    const styleHost = styleHostRef.current;
    if (!bodyHost || !styleHost) return;
    let active = true;
    const detachLinks = installDocumentLinkGuard(bodyHost);
    bodyHost.replaceChildren();
    styleHost.replaceChildren();
    setLoading(true);
    setError(null);

    void renderAsync(cloneBytesToArrayBuffer(bytes), bodyHost, styleHost, {
      className: "pamu-docx",
      inWrapper: true,
      ignoreFonts: true,
      breakPages: true,
      renderHeaders: true,
      renderFooters: true,
      renderFootnotes: true,
      renderEndnotes: true,
      useBase64URL: true,
    })
      .then(() => {
        if (!active) return;
        setLoading(false);
        const next = measureDocxMetrics(viewportRef.current, bodyHost);
        if (next !== null) setMetrics(next);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(
          err instanceof Error
            ? err.message
            : t("documentPreview.loadErrorDescription"),
        );
        setLoading(false);
      });

    return () => {
      active = false;
      detachLinks();
      bodyHost.replaceChildren();
      styleHost.replaceChildren();
    };
  }, [bytes, t]);

  useEffect(() => {
    if (loading) return;
    const viewport = viewportRef.current;
    const bodyHost = bodyHostRef.current;
    if (!viewport || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const next = measureDocxMetrics(viewport, bodyHost);
      if (next !== null) setMetrics(next);
    };
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    if (bodyHost) observer.observe(bodyHost);
    return () => observer.disconnect();
  }, [loading]);

  if (error) {
    // Keep body/style host refs mounted so switching to a valid DOCX clears the error and renders immediately.
  }

  return (
    <div
      data-testid="docx-document-viewer"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {error ? (
        <EmptyState
          compact
          icon={
            <AlertCircle className="size-4 text-destructive-surface-foreground" />
          }
          title={t("documentPreview.loadErrorTitle")}
          description={error}
          className="min-h-0 flex-1"
        />
      ) : (
        <div className="flex h-10 shrink-0 items-center justify-end gap-1 border-b border-border-subtle bg-card px-3">
          <ZoomControls
            zoom={zoom}
            minZoom={MIN_DOCX_ZOOM}
            maxZoom={MAX_DOCX_ZOOM}
            onZoomOut={() =>
              setZoom((z) =>
                Math.max(
                  MIN_DOCX_ZOOM,
                  Number((z - DOCX_ZOOM_STEP).toFixed(2)),
                ),
              )
            }
            onZoomIn={() =>
              setZoom((z) =>
                Math.min(
                  MAX_DOCX_ZOOM,
                  Number((z + DOCX_ZOOM_STEP).toFixed(2)),
                ),
              )
            }
            onResetZoom={() => setZoom(1)}
          />
        </div>
      )}

      <section
        ref={viewportRef}
        aria-label={fileName}
        className={
          error
            ? "hidden"
            : "relative min-h-0 flex-1 overflow-auto bg-panel p-4"
        }
      >
        {loading && (
          <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
            <AppSpinner className="size-4" />
            <span>{t("documentPreview.loading")}</span>
          </div>
        )}
        <div ref={styleHostRef} className="hidden" />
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
            <div ref={bodyHostRef} className="max-w-none" />
          </div>
        </div>
      </section>
    </div>
  );
}
