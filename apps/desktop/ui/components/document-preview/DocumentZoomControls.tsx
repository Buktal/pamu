/**
 * Shared compact zoom controls for read-only PDF, DOCX, and PPTX document viewer toolbars.
 */
import { ZoomIn, ZoomOut } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";

// Renders compact zoom-out, percentage reset, and zoom-in controls shared across document viewers.
export function DocumentZoomControls({
  zoom,
  minZoom,
  maxZoom,
  onZoomOut,
  onZoomIn,
  onResetZoom,
}: {
  zoom: number;
  minZoom: number;
  maxZoom: number;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onResetZoom: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-1">
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        disabled={zoom <= minZoom}
        aria-label={t("documentPreview.zoomOut")}
        onClick={onZoomOut}
      >
        <ZoomOut className="size-3.5" />
      </Button>
      <Pressable
        type="button"
        aria-label={t("documentPreview.zoomReset")}
        onClick={onResetZoom}
        className="inline-flex h-6 min-w-11 cursor-pointer items-center justify-center rounded-md px-1.5 font-mono text-xs tabular-nums text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {Math.round(zoom * 100)}%
      </Pressable>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        disabled={zoom >= maxZoom}
        aria-label={t("documentPreview.zoomIn")}
        onClick={onZoomIn}
      >
        <ZoomIn className="size-3.5" />
      </Button>
    </div>
  );
}
