/**
 * Read-only PPTX slide viewer with auto-fit scaling, slide navigation, interactive element
 * hit-testing overlays, and an inline CJK-IME-safe note bar for queueing `sourceKind: "pptx"` quotes.
 */
import { cn } from "cn";
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Crosshair,
  MessageSquarePlus,
} from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { AppSpinner } from "@/components/Spinner";
import { Input } from "@/components/ui/input";
import { ZoomControls } from "@/components/ZoomControls";
import { isImeComposing } from "@/lib/shortcuts";
import { PptxElementActionBar, PptxPickOverlay } from "./PptxElementActionBar";
import {
  MAX_PPTX_ZOOM,
  MIN_PPTX_ZOOM,
  usePptxDocumentViewer,
} from "./usePptxDocumentViewer";

export interface PptxDocumentViewerProps {
  bytes: Uint8Array;
  fileName: string;
  relativePath?: string;
  targetScopeId?: string | null;
}

// Renders the interactive slide viewer toolbar, auto-fit stage, hit-test box, and element quote bar.
export default function PptxDocumentViewer({
  bytes,
  fileName,
  relativePath,
  targetScopeId = null,
}: PptxDocumentViewerProps) {
  const { t } = useTranslation();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageHostRef = useRef<HTMLDivElement | null>(null);
  const viewer = usePptxDocumentViewer({
    bytes,
    fileName,
    relativePath,
    targetScopeId,
    viewportRef,
    stageHostRef,
  });

  if (viewer.error) {
    return (
      <EmptyState
        compact
        icon={
          <AlertCircle className="size-4 text-destructive-surface-foreground" />
        }
        title={t("documentPreview.loadErrorTitle")}
        description={viewer.error}
        className="min-h-0 flex-1"
      />
    );
  }

  const activeBox = viewer.selectedElement ?? viewer.hoveredElement;
  const scaledW = Math.max(1, viewer.slideWidth * viewer.effectiveScale);
  const scaledH = Math.max(1, viewer.slideHeight * viewer.effectiveScale);

  return (
    <section
      data-testid="pptx-document-viewer"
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
        if (event.key === "ArrowLeft" && viewer.slideIndex > 0) {
          event.preventDefault();
          viewer.goToSlide(viewer.slideIndex - 1);
        } else if (
          event.key === "ArrowRight" &&
          viewer.slideIndex < viewer.slideCount - 1
        ) {
          event.preventDefault();
          viewer.goToSlide(viewer.slideIndex + 1);
        }
      }}
      className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background outline-none"
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-card px-3">
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={viewer.slideIndex <= 0}
            aria-label={t("documentPreview.previousSlide")}
            onClick={() => viewer.goToSlide(viewer.slideIndex - 1)}
          >
            <ChevronLeft className="size-3.5" />
          </Button>
          <Input
            value={viewer.slideCount > 0 ? viewer.slideInput : "—"}
            disabled={viewer.slideCount <= 0}
            aria-label={t("documentPreview.slideInputLabel")}
            inputMode="numeric"
            onChange={(event) => viewer.setSlideInput(event.target.value)}
            onBlur={viewer.commitSlideInput}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || isImeComposing(event.nativeEvent))
                return;
              event.preventDefault();
              viewer.commitSlideInput();
            }}
            className="h-6 w-11 px-1.5 text-center font-mono text-xs tabular-nums"
          />
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {viewer.slideCount > 0
              ? t("documentPreview.slideOfTotal", { total: viewer.slideCount })
              : "/ —"}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={
              viewer.slideCount <= 0 ||
              viewer.slideIndex >= viewer.slideCount - 1
            }
            aria-label={t("documentPreview.nextSlide")}
            onClick={() => viewer.goToSlide(viewer.slideIndex + 1)}
          >
            <ChevronRight className="size-3.5" />
          </Button>
        </div>

        <div className="flex items-center gap-1">
          {viewer.canReference && viewer.slideCount > 0 && (
            <>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="pptx-reference-slide"
                title={t("documentPreview.referenceSlide")}
                aria-label={t("documentPreview.referenceSlide")}
                onClick={viewer.referenceCurrentSlide}
              >
                <MessageSquarePlus className="size-3.5" />
                <span className="@max-[560px]:hidden">
                  {t("documentPreview.referenceSlide")}
                </span>
              </Button>
              <Button
                type="button"
                variant={viewer.picking ? "secondary" : "ghost"}
                size="xs"
                aria-pressed={viewer.picking}
                data-testid="pptx-pick-element-toggle"
                title={
                  viewer.picking
                    ? t("documentPreview.cancelPick")
                    : t("documentPreview.pickElement")
                }
                aria-label={
                  viewer.picking
                    ? t("documentPreview.cancelPick")
                    : t("documentPreview.pickElement")
                }
                onClick={viewer.togglePicking}
              >
                <Crosshair className="size-3.5" />
                <span className="@max-[560px]:hidden">
                  {viewer.picking
                    ? t("documentPreview.cancelPick")
                    : t("documentPreview.pickElement")}
                </span>
              </Button>
              <span
                aria-hidden="true"
                className="mx-1 h-4 w-px shrink-0 bg-border-subtle"
              />
            </>
          )}
          <ZoomControls
            zoom={viewer.zoom}
            minZoom={MIN_PPTX_ZOOM}
            maxZoom={MAX_PPTX_ZOOM}
            onZoomOut={viewer.zoomOut}
            onZoomIn={viewer.zoomIn}
            onResetZoom={viewer.resetZoom}
          />
        </div>
      </div>

      <section
        ref={viewportRef}
        aria-label={fileName}
        className="relative flex min-h-0 flex-1 flex-col items-center overflow-auto bg-panel p-5"
      >
        {viewer.loading && (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <AppSpinner className="size-4" />
            <span>{t("documentPreview.loading")}</span>
          </div>
        )}
        {!viewer.loading && viewer.slideCount === 0 && (
          <EmptyState compact title={t("documentPreview.emptyPresentation")} />
        )}
        {viewer.picking && !viewer.selectedElement && (
          <div className="pointer-events-none absolute top-3 left-1/2 z-20 -translate-x-1/2 rounded-md border border-border bg-popover px-2.5 py-1 text-xs text-muted-foreground shadow-md">
            {t("documentPreview.pickingHint")}
          </div>
        )}
        <div
          style={{ width: scaledW, height: scaledH }}
          className={cn(
            "relative shrink-0 overflow-hidden rounded-lg border border-border bg-card",
            viewer.loading || viewer.slideCount === 0 ? "hidden" : undefined,
          )}
        >
          <div
            ref={stageHostRef}
            style={{
              width: viewer.slideWidth,
              height: viewer.slideHeight,
              transform: `scale(${viewer.effectiveScale})`,
              transformOrigin: "top left",
            }}
          />
          {viewer.picking && (
            <PptxPickOverlay
              slideWidth={viewer.slideWidth}
              slideHeight={viewer.slideHeight}
              activeBox={activeBox}
              selectedKey={viewer.selectedElement?.key ?? null}
              onPointerMove={viewer.handleOverlayPointerMove}
              onClick={viewer.handleOverlayClick}
            />
          )}
        </div>
        {viewer.selectedElement && (
          <PptxElementActionBar
            slideNumber={viewer.slideIndex + 1}
            element={viewer.selectedElement}
            noteDraft={viewer.noteDraft}
            noteInputRef={viewer.noteInputRef}
            onNoteChange={viewer.setNoteDraft}
            onConfirm={viewer.referenceSelectedElement}
            onClose={viewer.clearSelection}
          />
        )}
      </section>
    </section>
  );
}
