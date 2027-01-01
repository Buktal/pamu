/**
 * Floating 3x3 directional pan pad rendered in the bottom-right corner of zoomed dialog viewports,
 * enabling single-pointer panning and recentering without pointer dragging (WCAG 2.2 SC 2.5.7 / 2.5.8).
 */
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  LocateFixed,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { PAN_STEP } from "./useImageZoomPan";

interface ViewportPanPadProps {
  disabled?: boolean;
  onPan: (dx: number, dy: number) => void;
  onResetPan: () => void;
}

const PAN_CONTROLS = [
  {
    id: "up",
    labelKey: "markdown.panUp",
    Icon: ChevronUp,
    gridClassName: "col-start-2 row-start-1",
    dx: 0,
    dy: PAN_STEP,
  },
  {
    id: "left",
    labelKey: "markdown.panLeft",
    Icon: ChevronLeft,
    gridClassName: "col-start-1 row-start-2",
    dx: PAN_STEP,
    dy: 0,
  },
  {
    id: "center",
    labelKey: "markdown.panReset",
    Icon: LocateFixed,
    gridClassName: "col-start-2 row-start-2",
    dx: 0,
    dy: 0,
  },
  {
    id: "right",
    labelKey: "markdown.panRight",
    Icon: ChevronRight,
    gridClassName: "col-start-3 row-start-2",
    dx: -PAN_STEP,
    dy: 0,
  },
  {
    id: "down",
    labelKey: "markdown.panDown",
    Icon: ChevronDown,
    gridClassName: "col-start-2 row-start-3",
    dx: 0,
    dy: -PAN_STEP,
  },
] as const;

// Renders a compact bottom-right directional pan pad with 24x24px single-pointer buttons.
export function ViewportPanPad({
  disabled = false,
  onPan,
  onResetPan,
}: ViewportPanPadProps) {
  const { t } = useTranslation();
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

  return (
    <fieldset
      aria-label={t("markdown.panControls")}
      data-testid="zoomable-dialog-pan-pad"
      onPointerDown={stop}
      onWheel={stop}
      onDoubleClick={stop}
      className="absolute bottom-4 right-4 z-20 m-0 grid grid-cols-3 gap-0.5 rounded-xl border border-border bg-popover p-1.5 shadow-md"
    >
      {PAN_CONTROLS.map(({ id, labelKey, Icon, gridClassName, dx, dy }) => {
        const label = t(labelKey);
        return (
          <Tooltip key={id}>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-pan-direction={id}
                  aria-label={label}
                  disabled={disabled}
                  onClick={() =>
                    id === "center" ? onResetPan() : onPan(dx, dy)
                  }
                  className={gridClassName}
                />
              }
            >
              <Icon className="size-4" />
            </TooltipTrigger>
            <AppTooltipContent side="top">
              <span className="text-sm">{label}</span>
            </AppTooltipContent>
          </Tooltip>
        );
      })}
    </fieldset>
  );
}
