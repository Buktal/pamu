/**
 * Read-only PDF viewer backed by `react-pdf` and `pdfjs-dist` with local bundled worker,
 * offline CMap support (`/pdfjs/cmaps/`), 50%-300% zoom, and CJK-IME-safe page jumping.
 */
import { AlertCircle, ChevronLeft, ChevronRight } from "lucide-react";
import pdfWorkerSrc from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Document, Page, pdfjs } from "react-pdf";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { AppSpinner } from "@/components/Spinner";
import { Input } from "@/components/ui/input";
import { ZoomControls } from "@/components/ZoomControls";
import { isImeComposing } from "@/lib/shortcuts";
import {
  cloneBytesForWorker,
  installDocumentLinkGuard,
} from "./documentPreviewModel";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerSrc;

const MIN_PDF_ZOOM = 0.5;
const MAX_PDF_ZOOM = 3.0;
const PDF_ZOOM_STEP = 0.25;

// Resolves `/pdfjs/cmaps/` to an absolute URL so blob-backed PDF.js workers never fail relative fetches.
function resolvePdfJsCMapUrl(): string {
  if (typeof window === "undefined") return "/pdfjs/cmaps/";
  const baseUrl = new URL(
    import.meta.env.BASE_URL || "/",
    window.location.href,
  );
  return new URL("pdfjs/cmaps/", baseUrl).href;
}

export interface PdfDocumentViewerProps {
  bytes: Uint8Array;
  fileName: string;
}

// Renders a single-page-controlled scrollable PDF view with selectable text layer and zoom controls.
export default function PdfDocumentViewer({
  bytes,
  fileName,
}: PdfDocumentViewerProps) {
  const { t } = useTranslation();
  const [pageCount, setPageCount] = useState(0);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [zoom, setZoom] = useState(1);
  const [loadError, setLoadError] = useState<string | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const fileProp = useMemo(
    () => ({ data: cloneBytesForWorker(bytes) }),
    [bytes],
  );
  const pdfOptions = useMemo(
    () => ({ cMapUrl: resolvePdfJsCMapUrl(), cMapPacked: true }),
    [],
  );

  useEffect(() => {
    void loadError;
    const viewport = viewportRef.current;
    if (!viewport) return;
    return installDocumentLinkGuard(viewport);
  }, [loadError]);

  useEffect(() => {
    void bytes;
    setPageCount(0);
    setPageNumber(1);
    setPageInput("1");
    setZoom(1);
    setLoadError(null);
  }, [bytes]);

  const goToPage = (target: number) => {
    if (pageCount <= 0) return;
    const next = Math.max(1, Math.min(pageCount, target));
    setPageNumber(next);
    setPageInput(String(next));
    viewportRef.current?.scrollTo({ top: 0 });
  };

  const commitPageInput = () => {
    const parsed = Number.parseInt(pageInput.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
      setPageInput(String(pageNumber));
      return;
    }
    goToPage(parsed);
  };

  if (loadError) {
    return (
      <EmptyState
        compact
        icon={
          <AlertCircle className="size-4 text-destructive-surface-foreground" />
        }
        title={t("documentPreview.loadErrorTitle")}
        description={loadError}
        className="min-h-0 flex-1"
      />
    );
  }

  return (
    <section
      data-testid="pdf-document-viewer"
      aria-label={fileName}
      tabIndex={-1}
      onKeyDown={(event) => {
        const target = event.target as HTMLElement | null;
        if (
          target?.tagName === "INPUT" ||
          target?.tagName === "TEXTAREA" ||
          target?.isContentEditable ||
          isImeComposing(event.nativeEvent)
        ) {
          return;
        }
        if (event.key === "ArrowLeft" && pageNumber > 1) {
          event.preventDefault();
          goToPage(pageNumber - 1);
        } else if (event.key === "ArrowRight" && pageNumber < pageCount) {
          event.preventDefault();
          goToPage(pageNumber + 1);
        }
      }}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background outline-none"
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-card px-3">
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={pageNumber <= 1}
            aria-label={t("documentPreview.previousPage")}
            onClick={() => goToPage(pageNumber - 1)}
          >
            <ChevronLeft className="size-3.5" />
          </Button>
          <Input
            value={pageCount > 0 ? pageInput : "—"}
            disabled={pageCount <= 0}
            aria-label={t("documentPreview.pageInputLabel")}
            inputMode="numeric"
            onChange={(event) => setPageInput(event.target.value)}
            onBlur={commitPageInput}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || isImeComposing(event.nativeEvent))
                return;
              event.preventDefault();
              commitPageInput();
            }}
            className="h-6 w-12 px-1.5 text-center font-mono text-xs tabular-nums"
          />
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {pageCount > 0
              ? t("documentPreview.pageOfTotal", { total: pageCount })
              : "/ —"}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={pageCount <= 0 || pageNumber >= pageCount}
            aria-label={t("documentPreview.nextPage")}
            onClick={() => goToPage(pageNumber + 1)}
          >
            <ChevronRight className="size-3.5" />
          </Button>
        </div>

        <ZoomControls
          zoom={zoom}
          minZoom={MIN_PDF_ZOOM}
          maxZoom={MAX_PDF_ZOOM}
          onZoomOut={() =>
            setZoom((z) =>
              Math.max(MIN_PDF_ZOOM, Number((z - PDF_ZOOM_STEP).toFixed(2))),
            )
          }
          onZoomIn={() =>
            setZoom((z) =>
              Math.min(MAX_PDF_ZOOM, Number((z + PDF_ZOOM_STEP).toFixed(2))),
            )
          }
          onResetZoom={() => setZoom(1)}
        />
      </div>

      <section
        ref={viewportRef}
        aria-label={fileName}
        className="flex min-h-0 flex-1 justify-center overflow-auto bg-panel p-4"
      >
        <Document
          file={fileProp}
          options={pdfOptions}
          externalLinkRel="noopener noreferrer"
          onItemClick={({ pageNumber: targetPage }) => {
            if (typeof targetPage === "number" && targetPage >= 1) {
              goToPage(targetPage);
            }
          }}
          suspense={false}
          loading={
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <AppSpinner className="size-4" />
              <span>{t("documentPreview.loading")}</span>
            </div>
          }
          onLoadSuccess={({ numPages }) => {
            setPageCount(numPages);
            setPageNumber((current) =>
              Math.max(1, Math.min(numPages, current)),
            );
          }}
          onLoadError={(err) => {
            const isPassword =
              err.name === "PasswordException" ||
              err.message.toLowerCase().includes("password");
            setLoadError(
              isPassword
                ? t("documentPreview.passwordProtected")
                : err.message || t("documentPreview.loadErrorDescription"),
            );
          }}
          onSourceError={(err) =>
            setLoadError(
              err.message || t("documentPreview.loadErrorDescription"),
            )
          }
        >
          {pageCount > 0 && (
            <div className="overflow-hidden rounded-lg border border-border bg-card">
              <Page
                pageNumber={pageNumber}
                scale={zoom}
                renderTextLayer
                renderAnnotationLayer
                loading={null}
              />
            </div>
          )}
        </Document>
      </section>
    </section>
  );
}
