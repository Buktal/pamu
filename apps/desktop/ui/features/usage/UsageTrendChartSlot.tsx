/**
 * Lazy-loaded chart slot for the Settings Usage Stats daily token trend chart.
 * Isolates `recharts` behind `React.lazy`, `Suspense`, and a local `ErrorBoundary`
 * so the cold-start desktop bundle never loads chart internals and failures degrade safely.
 */
import type { UsageDailyPoint } from "@pamu/contracts";
import {
  Component,
  type ErrorInfo,
  lazy,
  type ReactNode,
  Suspense,
} from "react";
import { useTranslation } from "react-i18next";

const LazyUsageTrendChart = lazy(() => import("./UsageTrendChart"));

interface ChartBoundaryProps {
  fallbackText: string;
  children: ReactNode;
}

interface ChartBoundaryState {
  hasError: boolean;
}

/** Local React error boundary isolating chart render failures from surrounding breakdown tables. */
class ChartErrorBoundary extends Component<
  ChartBoundaryProps,
  ChartBoundaryState
> {
  state: ChartBoundaryState = { hasError: false };

  // Transitions the boundary into fallback mode when a chart child throws during render.
  static getDerivedStateFromError(): ChartBoundaryState {
    return { hasError: true };
  }

  // Absorbs chart errors locally so sibling tables remain interactive.
  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error boundary isolates chart failure cleanly without crashing the settings page.
  }

  // Renders either the fallback degradation banner or the wrapped lazy chart subtree.
  render() {
    if (this.state.hasError) {
      return (
        <div
          data-testid="usage-trend-chart-error"
          className="flex h-56 items-center justify-center rounded-lg border border-border-subtle bg-surface px-4 text-ui-sm text-muted-foreground"
        >
          {this.props.fallbackText}
        </div>
      );
    }
    return this.props.children;
  }
}

export interface UsageTrendChartSlotProps {
  points: readonly UsageDailyPoint[];
}

// Mounts the lazy-loaded Recharts daily trend chart with empty, loading, and error fallbacks.
export function UsageTrendChartSlot({ points }: UsageTrendChartSlotProps) {
  const { t } = useTranslation();

  if (points.length === 0) {
    return (
      <div className="flex h-40 items-center justify-center rounded-lg border border-border-subtle bg-surface px-4 text-ui-sm text-muted-foreground">
        {t("usage.trendEmpty")}
      </div>
    );
  }

  // Defer Recharts ResponsiveContainer mount to client environments with a live viewport.
  if (typeof window === "undefined") {
    return (
      <div className="flex h-56 items-center justify-center rounded-lg border border-border-subtle bg-surface px-4 text-ui-sm text-muted-foreground">
        {t("usage.trendLoading")}
      </div>
    );
  }

  return (
    <ChartErrorBoundary fallbackText={t("usage.trendError")}>
      <Suspense
        fallback={
          <div className="flex h-56 items-center justify-center rounded-lg border border-border-subtle bg-surface px-4 text-ui-sm text-muted-foreground">
            {t("usage.trendLoading")}
          </div>
        }
      >
        <LazyUsageTrendChart points={points} />
      </Suspense>
    </ChartErrorBoundary>
  );
}
