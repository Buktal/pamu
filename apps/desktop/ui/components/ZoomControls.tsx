/**
 * Shared zoom-out, percentage reset, and zoom-in control strip used across
 * read-only document preview toolbars (`density="compact"`) and zoomable modal headers (`density="default"`).
 */
import { cn } from "cn";
import { ZoomIn, ZoomOut } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";

export interface ZoomControlsProps {
  zoom: number;
  minZoom: number;
  maxZoom: number;
  density?: "compact" | "default";
  onZoomOut: () => void;
  onZoomIn: () => void;
  onResetZoom: () => void;
}

// Renders zoom-out, percentage reset (inactive cursor at 100%), and zoom-in buttons.
export function ZoomControls({
  zoom,
  minZoom,
  maxZoom,
  density = "compact",
  onZoomOut,
  onZoomIn,
  onResetZoom,
}: ZoomControlsProps) {
  const { t } = useTranslation();
  const isCompact = density === "compact";
  const isAtDefault = Math.abs(zoom - 1) < 0.005;
  const buttonSize = isCompact ? "icon-xs" : "icon-sm";
  const iconClass = isCompact ? "size-3.5" : "size-4";
  const percentText = `${Math.round(zoom * 100)}%`;

  const zoomOutBtn = (
    <Button
      type="button"
      variant="ghost"
      size={buttonSize}
      disabled={zoom <= minZoom}
      aria-label={t("markdown.zoomOut")}
      onClick={onZoomOut}
    >
      <ZoomOut className={iconClass} />
    </Button>
  );

  const zoomInBtn = (
    <Button
      type="button"
      variant="ghost"
      size={buttonSize}
      disabled={zoom >= maxZoom}
      aria-label={t("markdown.zoomIn")}
      onClick={onZoomIn}
    >
      <ZoomIn className={iconClass} />
    </Button>
  );

  return (
    <div className="flex items-center gap-1">
      {isCompact ? (
        zoomOutBtn
      ) : (
        <Tooltip>
          <TooltipTrigger render={zoomOutBtn} />
          <AppTooltipContent side="bottom">
            <span className="text-sm">{t("markdown.zoomOut")}</span>
          </AppTooltipContent>
        </Tooltip>
      )}

      <Pressable
        type="button"
        aria-label={t("markdown.zoomReset")}
        onClick={onResetZoom}
        className={cn(
          "inline-flex items-center justify-center rounded-md font-mono text-xs tabular-nums text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          isCompact ? "h-6 min-w-11 px-1.5" : "h-7 min-w-12 px-2",
          isAtDefault
            ? "cursor-default"
            : "cursor-pointer hover:bg-hover hover:text-foreground",
        )}
      >
        {percentText}
      </Pressable>

      {isCompact ? (
        zoomInBtn
      ) : (
        <Tooltip>
          <TooltipTrigger render={zoomInBtn} />
          <AppTooltipContent side="bottom">
            <span className="text-sm">{t("markdown.zoomIn")}</span>
          </AppTooltipContent>
        </Tooltip>
      )}
    </div>
  );
}
