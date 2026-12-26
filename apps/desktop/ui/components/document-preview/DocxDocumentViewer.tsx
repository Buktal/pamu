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
import { DocumentZoomControls } from "./DocumentZoomControls";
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

// Measures the rendered DOCX container and computes a bounded fit-to-width scale factor.
function measureDocxFit(
  viewport: HTMLElement | null,
  host: HTMLElement | null,
) {
  const page = host?.querySelector<HTMLElement>(".pamu-docx");
  if (!viewport || !page || page.scrollWidth <= 0) return null;
  return computeContainerFitScale(
    viewport.clientWidth,
    page.scrollWidth,
    32,
    0.3,
    1,
  );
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
  const [fitScale, setFitScale] = useState(1);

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
        const nextFit = measureDocxFit(viewportRef.current, bodyHost);
        if (nextFit !== null) setFitScale(nextFit);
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
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const nextFit = measureDocxFit(viewport, bodyHostRef.current);
      if (nextFit !== null) setFitScale(nextFit);
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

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
          <DocumentZoomControls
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
            : "relative min-h-0 flex-1 overflow-auto bg-panel p-4 [scrollbar-gutter:stable]"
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
          style={{
            transform: `scale(${fitScale * zoom})`,
            transformOrigin: "top center",
          }}
          className="mx-auto flex justify-center"
        >
          <div ref={bodyHostRef} className="max-w-none" />
        </div>
      </section>
    </div>
  );
}
