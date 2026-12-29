/**
 * Renders the unified Pamu brand badge from the canonical `public/pamu.svg` app emblem,
 * or a theme-adaptive monochrome twin-pane glyph (`currentColor`) for quiet sidebar and titlebar chrome.
 */
import { cn } from "cn";
import { useId } from "react";

export type BrandBadgeVariant = "color" | "monochrome";

// Mirrors canonical `public/pamu.svg` twin-pane coordinates scaled to 97.6% full-bleed inside 512x512.
const PANE_BACK_TRANSFORM = "rotate(-10 216 216)";
const PANE_FRONT_TRANSFORM = "rotate(8 296 296)";
const PANE_GROUP_TRANSFORM =
  "translate(256 256) scale(1.6138) translate(-255.3 -255.3)";
const PANE_BACK_CUTOUT_PATH =
  "M -300,-300 H 900 V 900 H -300 Z M 168,108 H 264 A 60,60 0 0 1 324,168 V 264 A 60,60 0 0 1 264,324 H 168 A 60,60 0 0 1 108,264 V 168 A 60,60 0 0 1 168,108 Z";
const PANE_FRONT_CUTOUT_PATH =
  "M -300,-300 H 900 V 900 H -300 Z M 248,188 H 344 A 60,60 0 0 1 404,248 V 344 A 60,60 0 0 1 344,404 H 248 A 60,60 0 0 1 188,344 V 248 A 60,60 0 0 1 248,188 Z";

// Canonical Pamu emblem rendered as colorful `public/pamu.svg` in dialogs or quiet monochrome in shell rails.
export function BrandBadge({
  variant = "color",
  className,
}: {
  variant?: BrandBadgeVariant;
  className?: string;
}) {
  const uid = useId();
  if (variant === "monochrome") {
    const backClipId = `${uid}-back`;
    const backCutoutId = `${uid}-back-cutout`;
    const frontCutoutId = `${uid}-front-cutout`;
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
        <defs>
          <clipPath id={backClipId}>
            <rect
              x="108"
              y="108"
              width="216"
              height="216"
              rx="60"
              transform={PANE_BACK_TRANSFORM}
            />
          </clipPath>
          <clipPath id={backCutoutId}>
            <path
              d={PANE_BACK_CUTOUT_PATH}
              clipRule="evenodd"
              transform={PANE_BACK_TRANSFORM}
            />
          </clipPath>
          <clipPath id={frontCutoutId}>
            <path
              d={PANE_FRONT_CUTOUT_PATH}
              clipRule="evenodd"
              transform={PANE_FRONT_TRANSFORM}
            />
          </clipPath>
        </defs>
        <g transform={PANE_GROUP_TRANSFORM}>
          {/* Wrapper `<g clipPath>` keeps clip paths in shared group space rather than each rect's rotated local frame. */}
          <g clipPath={`url(#${frontCutoutId})`}>
            <rect
              x="108"
              y="108"
              width="216"
              height="216"
              rx="60"
              transform={PANE_BACK_TRANSFORM}
              fill="currentColor"
              fillOpacity={0.36}
            />
          </g>
          <g clipPath={`url(#${backCutoutId})`}>
            <rect
              x="188"
              y="188"
              width="216"
              height="216"
              rx="60"
              transform={PANE_FRONT_TRANSFORM}
              fill="currentColor"
              fillOpacity={0.96}
            />
          </g>
          <g clipPath={`url(#${backClipId})`}>
            <rect
              x="188"
              y="188"
              width="216"
              height="216"
              rx="60"
              transform={PANE_FRONT_TRANSFORM}
              fill="currentColor"
              fillOpacity={0.62}
            />
          </g>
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
