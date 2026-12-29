/**
 * Shared fullscreen dialog shell providing standardized zoom controls (`ZoomControls`),
 * optional extra action buttons, close trigger, and a wheel/drag-pannable viewport.
 */
import { cn } from "cn";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppDialogContent, AppDialogTitle } from "@/components/Overlays";
import { Dialog } from "@/components/ui/dialog";
import { ZoomControls } from "@/components/ZoomControls";
import {
  MAX_LIGHTBOX_ZOOM,
  MIN_LIGHTBOX_ZOOM,
  useImageZoomPan,
} from "./useImageZoomPan";

interface ZoomableDialogShellProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRequestClose?: () => void;
  title: string;
  titleMeta?: ReactNode;
  resetKey: string | null;
  viewportTestId: string;
  viewportBgClassName?: string;
  dialogHeightClassName?: string;
  toolbarActions?: ReactNode;
  viewportOverlay?: ReactNode;
  panDisabled?: boolean;
  cursorClassName?: string;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  children: ReactNode;
}

// Renders a bounded zoomable/pannable modal frame shared by image lightboxes and Mermaid zoom views.
export function ZoomableDialogShell({
  open,
  onOpenChange,
  onRequestClose,
  title,
  titleMeta,
  resetKey,
  viewportTestId,
  viewportBgClassName = "bg-panel",
  dialogHeightClassName = "h-[min(88dvh,54rem)]",
  toolbarActions,
  viewportOverlay,
  panDisabled = false,
  cursorClassName,
  onKeyDown,
  children,
}: ZoomableDialogShellProps) {
  const { t } = useTranslation();
  const zoom = useImageZoomPan({ resetKey });
  const requestOrClose = () => {
    if (onRequestClose) {
      onRequestClose();
      return;
    }
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          requestOrClose();
          return;
        }
        onOpenChange(next);
      }}
    >
      <AppDialogContent
        showCloseButton={false}
        onKeyDown={onKeyDown}
        className={cn(
          "flex max-w-[min(94vw,76rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(94vw,76rem)]",
          dialogHeightClassName,
        )}
      >
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-card px-4">
          <div className="flex min-w-0 items-baseline gap-2.5">
            <AppDialogTitle className="truncate text-base font-medium">
              {title}
            </AppDialogTitle>
            {titleMeta}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <ZoomControls
              zoom={zoom.scale}
              minZoom={MIN_LIGHTBOX_ZOOM}
              maxZoom={MAX_LIGHTBOX_ZOOM}
              density="default"
              onZoomOut={zoom.zoomOut}
              onZoomIn={zoom.zoomIn}
              onResetZoom={zoom.resetZoom}
            />

            {toolbarActions && (
              <>
                <span
                  aria-hidden="true"
                  className="mx-1 h-4 w-px shrink-0 bg-border-subtle"
                />
                {toolbarActions}
              </>
            )}

            <span
              aria-hidden="true"
              className="mx-1 h-4 w-px shrink-0 bg-border-subtle"
            />

            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("common.close")}
              onClick={requestOrClose}
            >
              <X className="size-4" />
            </Button>
          </div>
        </header>

        <section
          data-testid={viewportTestId}
          aria-label={title}
          onWheel={zoom.handleWheel}
          onPointerDown={panDisabled ? undefined : zoom.handlePointerDown}
          onPointerMove={panDisabled ? undefined : zoom.handlePointerMove}
          onPointerUp={panDisabled ? undefined : zoom.handlePointerUp}
          onPointerCancel={panDisabled ? undefined : zoom.handlePointerUp}
          onDoubleClick={panDisabled ? undefined : zoom.toggleDoubleClickZoom}
          className={cn(
            "relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-6 select-none",
            viewportBgClassName,
            cursorClassName ??
              (zoom.scale > 1
                ? zoom.dragging
                  ? "cursor-grabbing"
                  : "cursor-grab"
                : "cursor-zoom-in"),
          )}
        >
          <div
            style={{
              transform: `translate3d(${zoom.offset.x}px, ${zoom.offset.y}px, 0) scale(${zoom.scale})`,
            }}
            className="flex max-h-full max-w-full items-center justify-center transition-transform duration-100 ease-out motion-reduce:transition-none"
          >
            {children}
          </div>
          {viewportOverlay}
        </section>
      </AppDialogContent>
    </Dialog>
  );
}
