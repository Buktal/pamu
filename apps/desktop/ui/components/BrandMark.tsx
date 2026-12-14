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

// Large low-contrast geometric watermark anchored behind the centered home greeting.
export function BrandWatermark({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 180 180"
      fill="none"
      className={cn(
        "pointer-events-none select-none text-watermark",
        className,
      )}
    >
      <path
        d="M44 28H98C128 28 148 44 148 66C148 88 128 104 98 104H72V152H44V28Z"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M72 52H96C112 52 122 57 122 66C122 75 112 80 96 80H72V52Z"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </svg>
  );
}
