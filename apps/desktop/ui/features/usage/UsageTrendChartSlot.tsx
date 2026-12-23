/**
 * Lazy-loaded chart slot for the Settings Usage Stats daily token trend chart.
 * Isolates `recharts` behind `React.lazy`, `Suspense`, and a local `ErrorBoundary`
 * so the cold-start desktop bundle never loads chart internals and failures degrade safely.
 */
import type { UsageDailyPoint } from "@pamu/contracts";
import { lazy, Suspense } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { useTranslation } from "react-i18next";

const LazyUsageTrendChart = lazy(() => import("./UsageTrendChart"));

export interface UsageTrendChartSlotProps {
  points: readonly UsageDailyPoint[];
}

// Mounts the lazy-loaded Recharts daily trend chart with empty, loading, and error fallbacks.
export function UsageTrendChartSlot({ points }: UsageTrendChartSlotProps) {
  const { t } = useTranslation();

  if (points.length === 0) {
    return (
      <div className="flex h-40 items-center justify-center rounded-lg border border-border-subtle bg-surface px-4 text-sm text-muted-foreground">
        {t("usage.trendEmpty")}
      </div>
    );
  }

  // Defer Recharts ResponsiveContainer mount to client environments with a live viewport.
  if (typeof window === "undefined") {
    return (
      <div className="flex h-56 items-center justify-center rounded-lg border border-border-subtle bg-surface px-4 text-sm text-muted-foreground">
        {t("usage.trendLoading")}
      </div>
    );
  }

  return (
    <ErrorBoundary
      fallbackRender={() => (
        <div
          data-testid="usage-trend-chart-error"
          className="flex h-56 items-center justify-center rounded-lg border border-border-subtle bg-surface px-4 text-sm text-muted-foreground"
        >
          {t("usage.trendError")}
        </div>
      )}
    >
      <Suspense
        fallback={
          <div className="flex h-56 items-center justify-center rounded-lg border border-border-subtle bg-surface px-4 text-sm text-muted-foreground">
            {t("usage.trendLoading")}
          </div>
        }
      >
        <LazyUsageTrendChart points={points} />
      </Suspense>
    </ErrorBoundary>
  );
}
