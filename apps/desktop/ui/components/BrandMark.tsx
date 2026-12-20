/**
 * Renders the unified Pamu brand badge and large home canvas watermark from a single vector source.
 * `BrandBadge` renders the canonical `public/pamu.svg` emblem directly, while `BrandWatermark`
 * reuses the exact same folded-ribbon `P` SVG paths recolored through semantic theme tokens.
 */
import { cn } from "cn";

// Canonical folded-ribbon `P` vector geometry mirrored verbatim from `apps/desktop/public/pamu.svg`.
const PAMU_RIBBON_PATH =
  "M 180.16260241553778,512.2210235640648 L 180.16263687106488,297.7338540538484 C 180.1626,229.1782 235.0740,166.3903 311.9000,166.3903 L 341.8323506235443,166.3902958043255 C 420.2644,166.3903 474.8812,228.9056 474.8812,297.8778 L 474.8811610598559,297.8778283430766 C 474.8812,371.4298 415.3153,429.3416 344.4962,429.3416 L 246.46240455645912,429.341618839496 L 293.32396777831747,363.0171451778496 L 344.5489894338932,363.0171451778496 C 378.1388,363.0171 408.7377,335.4858 408.7377,297.8541 L 408.73767305196424,297.8541495271608 C 408.7377,262.2093 380.2825,232.7596 344.2450,232.7596 L 310.231686620202,232.7595873977242 C 275.7507,232.7596 246.4624,260.4553 246.4624,297.8828 L 246.46240455645912,512.2210235640648 Z";
const PAMU_FOLD_PATH =
  "M 180.16260241553778,512.2210235640648 L 180.16260241553778,348.8324585115251 C 180.1626,282.4893 225.8766,232.2226 295.6109,232.2226 L 310.231686620202,232.7595873977242 C 275.7507,232.7596 246.4624,260.4553 246.4624,297.8828 L 246.46240455645912,512.2210235640648 Z";
const PAMU_RETURN_PATH =
  "M 246.46240455645912,429.341618839496 L 293.32396777831747,363.0171451778496 H 350 V 429.341618839496 Z";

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

// Large home canvas watermark sharing the exact folded-ribbon `P` silhouette from `public/pamu.svg`.
export function BrandWatermark({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      data-testid="brand-watermark"
      viewBox="120 130 415 415"
      fill="none"
      className={cn(
        "pamu-brand-watermark pointer-events-none aspect-square select-none text-watermark",
        className,
      )}
    >
      <defs>
        <clipPath id="pamu-watermark-ribbon-clip">
          <path d={PAMU_RIBBON_PATH} />
        </clipPath>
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
      <g
        clipPath="url(#pamu-watermark-ribbon-clip)"
        className="fill-current opacity-20 dark:opacity-25"
      >
        <path d={PAMU_FOLD_PATH} />
        <path d={PAMU_RETURN_PATH} />
      </g>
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
