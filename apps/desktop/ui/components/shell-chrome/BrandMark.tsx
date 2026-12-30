/**
 * Renders the unified Pamu brand badge from the canonical `public/pamu.svg` app emblem,
 * or a theme-adaptive monochrome translucent twin-pane glyph (`currentColor`) for shell chrome.
 */
import { cn } from "cn";

type BrandBadgeVariant = "color" | "monochrome";

// Mirrors canonical `public/pamu.svg` twin-pane coordinates scaled to 97.6% full-bleed inside 512x512.
const PANE_BACK_TRANSFORM = "rotate(-10 216 216)";
const PANE_FRONT_TRANSFORM = "rotate(8 296 296)";
const PANE_GROUP_TRANSFORM =
  "translate(256 256) scale(1.6138) translate(-255.3 -255.3)";

// Canonical Pamu emblem rendered as colorful `public/pamu.svg` in dialogs or quiet monochrome in shell rails.
export function BrandBadge({
  variant = "color",
  className,
}: {
  variant?: BrandBadgeVariant;
  className?: string;
}) {
  if (variant === "monochrome") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 512 512"
        data-testid="brand-badge"
        data-brand-variant="monochrome"
        className={cn(
          "pamu-brand-badge inline-block size-5 shrink-0 select-none text-foreground",
          className,
        )}
      >
        {/* Two overlapping translucent rects composite naturally to ~0.82 opacity with zero clip-edge seams. */}
        <g transform={PANE_GROUP_TRANSFORM}>
          <rect
            x="108"
            y="108"
            width="216"
            height="216"
            rx="60"
            transform={PANE_BACK_TRANSFORM}
            fill="currentColor"
            fillOpacity={0.34}
          />
          <rect
            x="188"
            y="188"
            width="216"
            height="216"
            rx="60"
            transform={PANE_FRONT_TRANSFORM}
            fill="currentColor"
            fillOpacity={0.72}
          />
        </g>
      </svg>
    );
  }
  return (
    <img
      src="/pamu.svg"
      alt=""
      aria-hidden="true"
      draggable={false}
      data-testid="brand-badge"
      data-brand-variant="color"
      className={cn(
        "pamu-brand-badge inline-block size-5 shrink-0 select-none object-contain",
        className,
      )}
    />
  );
}
