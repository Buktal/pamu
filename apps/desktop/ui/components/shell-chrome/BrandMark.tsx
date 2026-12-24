/**
 * Renders the unified Pamu brand badge and large home canvas watermark from a single vector source.
 * `BrandBadge` renders the canonical `public/pamu.svg` emblem directly, while `BrandWatermark`
 * reuses the exact same open-ribbon `P` SVG path recolored through semantic theme tokens.
 */
import { cn } from "cn";

// Canonical open-ribbon `P` vector geometry mirrored verbatim from `apps/desktop/public/pamu.svg`.
const PAMU_RIBBON_PATH =
  "M 110,456 A 14,14 0 0 1 96,442 V 208 A 152,152 0 0 1 248,56 H 276 A 152,152 0 0 1 276,360 H 214 A 14,14 0 0 1 200,346 V 294 A 14,14 0 0 1 214,280 H 276 A 72,72 0 0 0 276,136 H 248 A 72,72 0 0 0 176,208 V 442 A 14,14 0 0 1 162,456 Z";

// Canonical Pamu app icon (`public/pamu.svg`) placed in the top-left corner, footers, and dialogs.
export function BrandBadge({ className }: { className?: string }) {
  return (
    <img
      src="/pamu.svg"
      alt=""
      aria-hidden="true"
      draggable={false}
      data-testid="brand-badge"
      className={cn(
        "pamu-brand-badge inline-block size-5 shrink-0 select-none object-contain",
        className,
      )}
    />
  );
}

// Large home canvas watermark sharing the exact open-ribbon `P` silhouette from `public/pamu.svg`.
export function BrandWatermark({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      data-testid="brand-watermark"
      viewBox="22 16 480 480"
      fill="none"
      className={cn(
        "pamu-brand-watermark pointer-events-none aspect-square select-none text-watermark",
        className,
      )}
    >
      <defs>
        <filter
          id="pamu-watermark-blur"
          x="-5%"
          y="-5%"
          width="110%"
          height="110%"
        >
          <feGaussianBlur stdDeviation="1.4" />
        </filter>
      </defs>
      <g
        filter="url(#pamu-watermark-blur)"
        className="hidden fill-current opacity-15 dark:block"
      >
        <path d={PAMU_RIBBON_PATH} />
      </g>
      <path
        d={PAMU_RIBBON_PATH}
        className="fill-current opacity-[0.06] dark:opacity-[0.08]"
      />
      <path
        d={PAMU_RIBBON_PATH}
        stroke="currentColor"
        strokeWidth="1"
        vectorEffect="non-scaling-stroke"
        className="opacity-75 dark:opacity-100"
      />
    </svg>
  );
}
