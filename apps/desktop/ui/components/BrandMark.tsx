/**
 * Renders the geometric monochrome Pamu brand badge and ultra-subtle home canvas watermark.
 * Styled exclusively with semantic tokens so both light and dark modes stay crisp.
 */
import { cn } from "cn";

// Compact square brand emblem placed in the top-left corner of the desktop sidebar.
export function BrandBadge({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-primary font-serif text-sm font-semibold text-primary-foreground select-none",
        className,
      )}
    >
      P
    </span>
  );
}

// Large 5:4 low-contrast geometric watermark anchored behind the centered home greeting with theme-aware fade.
export function BrandWatermark({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 225 180"
      fill="none"
      className={cn(
        "pointer-events-none aspect-[5/4] select-none text-watermark",
        className,
      )}
    >
      <defs>
        <linearGradient id="pamu-watermark-fade" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.95" />
          <stop offset="62%" stopColor="currentColor" stopOpacity="0.45" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <g transform="translate(22.5 0)" stroke="url(#pamu-watermark-fade)">
        <path
          d="M44 28H98C128 28 148 44 148 66C148 88 128 104 98 104H72V152H44V28Z"
          strokeWidth="1.5"
        />
        <path
          d="M72 52H96C112 52 122 57 122 66C122 75 112 80 96 80H72V52Z"
          strokeWidth="1.5"
        />
      </g>
    </svg>
  );
}
