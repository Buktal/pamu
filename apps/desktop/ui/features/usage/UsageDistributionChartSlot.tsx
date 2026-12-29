/**
 * Lazy-loaded donut chart slot wrapping `UsageDistributionChart` with a local
 * `model | provider` toggle shown strictly when multiple agent instances have usage.
 */
import type {
  UsageModelBreakdown,
  UsageProviderBreakdown,
} from "@pamu/contracts";
import { lazy, Suspense, useState } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { useTranslation } from "react-i18next";
import { SegmentedControl } from "@/components/SegmentedControl";
import { countDistinctActiveAgents } from "./usageChartModel";

const LazyUsageDistributionChart = lazy(
  () => import("./UsageDistributionChart"),
);

type DistributionDimension = "model" | "provider";

const DIMENSIONS: readonly {
  value: DistributionDimension;
  labelKey: "usage.distributionTabModel" | "usage.distributionTabProvider";
}[] = [
  { value: "model", labelKey: "usage.distributionTabModel" },
  { value: "provider", labelKey: "usage.distributionTabProvider" },
];

export interface UsageDistributionChartSlotProps {
  models: readonly UsageModelBreakdown[];
  providers: readonly UsageProviderBreakdown[];
}

// Renders the tonal distribution card with optional Model/Agent switcher and lazy donut chart.
export function UsageDistributionChartSlot({
  models,
  providers,
}: UsageDistributionChartSlotProps) {
  const { t } = useTranslation();
  const [dimension, setDimension] = useState<DistributionDimension>("model");
  const canToggle = countDistinctActiveAgents(providers) > 1;
  const activeDimension = canToggle ? dimension : "model";
  const hasData =
    models.some((m) => m.tokens.totalTokens > 0) ||
    providers.some((p) => p.tokens.totalTokens > 0);

  return (
    <section
      data-testid="usage-distribution-card"
      className="flex flex-col gap-3 rounded-xl bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-medium text-foreground">
          {activeDimension === "model"
            ? t("usage.modelChartTitle")
            : t("usage.providerChartTitle")}
        </h3>
        {canToggle && (
          <SegmentedControl<DistributionDimension>
            value={activeDimension}
            onValueChange={setDimension}
            ariaLabel={t("usage.modelChartTitle")}
            size="sm"
            variant="recessed"
            testId="usage-distribution-mode-control"
            options={DIMENSIONS.map((opt) => ({
              value: opt.value,
              label: t(opt.labelKey),
            }))}
          />
        )}
      </div>

      {!hasData ? (
        <div className="flex h-40 items-center justify-center rounded-lg px-4 text-sm text-muted-foreground">
          {t("usage.emptyTable")}
        </div>
      ) : typeof window === "undefined" ? (
        <div className="flex h-56 items-center justify-center rounded-lg px-4 text-sm text-muted-foreground">
          {t("usage.trendLoading")}
        </div>
      ) : (
        <ErrorBoundary
          fallbackRender={() => (
            <div
              data-testid="usage-distribution-chart-error"
              className="flex h-56 items-center justify-center rounded-lg px-4 text-sm text-muted-foreground"
            >
              {t("usage.trendError")}
            </div>
          )}
        >
          <Suspense
            fallback={
              <div className="flex h-56 items-center justify-center rounded-lg px-4 text-sm text-muted-foreground">
                {t("usage.trendLoading")}
              </div>
            }
          >
            <LazyUsageDistributionChart
              models={models}
              providers={providers}
              dimension={activeDimension}
            />
          </Suspense>
        </ErrorBoundary>
      )}
    </section>
  );
}
