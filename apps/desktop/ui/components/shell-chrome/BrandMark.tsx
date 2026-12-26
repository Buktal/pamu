/**
 * Renders the unified Pamu brand badge from the canonical `public/pamu.svg` app emblem.
 */
import { cn } from "cn";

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
