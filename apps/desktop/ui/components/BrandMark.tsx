/**
 * Renders the geometric monochrome Pamu brand badge and ultra-subtle home canvas watermark.
 * Styled exclusively with semantic tokens so both light and dark modes stay crisp.
 */
import { cn } from "@/lib/utils";

// Compact square brand emblem placed in the top-left corner of the desktop sidebar.
export function BrandBadge({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-primary font-serif text-ui-control font-semibold text-primary-foreground select-none",
        className,
      )}
    >
      D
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
        d="M36 28H96C130.242 28 154 51.7584 154 90C154 128.242 130.242 152 96 152H36V28Z"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M66 56H94C113.882 56 126 69.1177 126 90C126 110.882 113.882 124 94 124H66V56Z"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </svg>
  );
}
