/**
 * Lazy-loaded Recharts donut chart + hairline-divided distribution list for
 * Settings -> Usage (model or agent breakdown).
 */
import type {
  UsageModelBreakdown,
  UsageProviderBreakdown,
} from "@pamu/contracts";
import { useReducedMotion } from "motion/react";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Cell, Pie, PieChart } from "recharts";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import { formatCompactTokens, formatPercent } from "@/lib/format";
import {
  buildUsageDistributionViewModel,
  type UsageDistributionSlice,
} from "./usageChartModel";
import { formatEstimatedAwareUsageUsd } from "./usageFormatters";

export interface UsageDistributionChartProps {
  models: readonly UsageModelBreakdown[];
  providers: readonly UsageProviderBreakdown[];
  dimension: "model" | "provider";
}

const PIE_MARGIN = { top: 4, right: 4, bottom: 4, left: 4 } as const;

// Renders a responsive Recharts donut chart paired with a clean hairline-separated legend list.
export default function UsageDistributionChart({
  models,
  providers,
  dimension,
}: UsageDistributionChartProps) {
  const { t } = useTranslation();
  const prefersReducedMotion = Boolean(useReducedMotion());
  const tokensUnit = t("usage.tokensUnit");
  const unknownModelLabel = t("usage.unknownModel");
  const unknownCostLabel = t("usage.confidenceUnknown");
  const otherLabel =
    dimension === "model"
      ? t("usage.distributionOther")
      : t("usage.distributionOtherProviders");
  const ariaLabel =
    dimension === "model"
      ? t("usage.modelChartTitle")
      : t("usage.providerChartTitle");

  const { chartConfig, slices, totalTokens } = useMemo(
    () =>
      buildUsageDistributionViewModel({
        models,
        providers,
        dimension,
        unknownModelLabel,
        otherLabel,
      }),
    [models, providers, dimension, unknownModelLabel, otherLabel],
  );

  const formatTooltipItem = useCallback(
    (
      value: unknown,
      name: unknown,
      item: { color?: string; payload?: unknown },
    ) => {
      const slice = item.payload as UsageDistributionSlice | undefined;
      const tokens =
        typeof value === "number" ? value : (slice?.totalTokens ?? 0);
      const share = slice?.share ?? 0;
      return (
        <>
          <span
            className="size-2 shrink-0 self-center rounded-full"
            style={{ backgroundColor: item.color ?? slice?.color }}
          />
          <div className="grid min-w-0 flex-1 gap-1">
            <div className="truncate text-muted-foreground">
              {slice?.label ?? String(name)}
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="font-mono font-medium text-foreground tabular-nums">
                {formatCompactTokens(tokens)} {tokensUnit}
              </span>
              <span className="font-mono text-muted-foreground tabular-nums">
                {formatPercent(share)}
              </span>
            </div>
          </div>
        </>
      );
    },
    [tokensUnit],
  );

  if (totalTokens <= 0) {
    return (
      <div className="flex h-40 items-center justify-center rounded-lg px-4 text-sm text-muted-foreground">
        {t("usage.emptyTable")}
      </div>
    );
  }

  return (
    <div
      data-testid="usage-distribution-chart-canvas"
      className="grid items-center gap-6 px-2 py-2 md:grid-cols-2"
    >
      <div className="relative mx-auto h-56 w-full max-w-64 self-center md:h-64 md:max-w-72">
        <ChartContainer
          config={chartConfig}
          role="region"
          aria-label={ariaLabel}
          className="relative z-20 aspect-auto h-56 w-full md:h-64"
        >
          <PieChart accessibilityLayer margin={PIE_MARGIN}>
            <ChartTooltip
              cursor={false}
              content={
                <ChartTooltipContent
                  hideLabel
                  indicator="line"
                  formatter={formatTooltipItem}
                  className="border-border bg-popover shadow-md"
                />
              }
            />
            <Pie
              data={slices}
              dataKey="totalTokens"
              nameKey="key"
              innerRadius="56%"
              outerRadius="86%"
              paddingAngle={slices.length > 1 ? 2 : 0}
              stroke="none"
              strokeWidth={0}
              isAnimationActive={!prefersReducedMotion}
            >
              {slices.map((slice) => (
                <Cell key={slice.key} fill={`var(--color-${slice.key})`} />
              ))}
            </Pie>
          </PieChart>
        </ChartContainer>
        <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center px-8 text-center">
          <div className="max-w-full truncate text-lg font-semibold text-foreground tabular-nums">
            {formatCompactTokens(totalTokens)}
          </div>
          <div className="max-w-full truncate text-sm text-subtle-foreground">
            {tokensUnit}
          </div>
        </div>
      </div>

      <ul className="m-0 min-w-0 list-none self-center p-0">
        {slices.map((slice) => {
          const showCost =
            slice.costConfidence !== "unknown" &&
            slice.totalPricedCostNanodollars !== null;
          const usd = showCost
            ? formatEstimatedAwareUsageUsd(
                slice.totalPricedCostNanodollars,
                slice.costConfidence,
                unknownCostLabel,
              )
            : null;
          return (
            <li
              key={slice.key}
              className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5 border-b border-border/50 py-2.5 last:border-b-0"
            >
              <span
                className="size-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: slice.color }}
              />
              <span className="min-w-0 truncate font-mono text-sm font-medium text-foreground">
                {slice.label}
              </span>
              <span className="font-mono text-sm text-muted-foreground tabular-nums">
                {formatPercent(slice.share)}
              </span>
              <div className="col-span-2 col-start-2 flex items-center justify-between gap-2 text-sm text-subtle-foreground tabular-nums">
                <span className="truncate">
                  {formatCompactTokens(slice.totalTokens)} {tokensUnit}
                </span>
                {usd !== null && (
                  <span className="shrink-0 font-mono">{usd}</span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
