/**
 * Lazy-loaded Recharts smooth multi-model daily token trend line chart for Settings -> Usage Stats.
 * Built on shadcn `ChartContainer` and `--chart-1..6` semantic tokens, loaded strictly via
 * `React.lazy` from `UsageTrendChartSlot.tsx`.
 */
import type {
  UsageDailyPoint,
  UsageDateRange,
  UsageModelBreakdown,
} from "@pamu/contracts";
import { useReducedMotion } from "motion/react";
import { type ComponentProps, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import { formatCompactTokens } from "@/lib/format";
import {
  buildDailyModelTrendViewModel,
  type DailyModelTrendDatum,
  filterPositiveTooltipPayload,
  type TrendSeriesSpec,
} from "./usageChartModel";
import { formatEstimatedAwareUsageUsd } from "./usageFormatters";

export interface UsageTrendChartProps {
  points: readonly UsageDailyPoint[];
  models: readonly UsageModelBreakdown[];
  dateRange: UsageDateRange;
  anchorDate?: Date;
}

const CHART_MARGIN = { top: 8, right: 16, left: 0, bottom: 0 } as const;

type TooltipContentProps = ComponentProps<typeof ChartTooltipContent>;

// Filters zero-usage model rows out of the multi-series hover tooltip.
function PositiveOnlyTooltipContent(props: TooltipContentProps) {
  const filtered = useMemo(
    () => filterPositiveTooltipPayload(props.payload),
    [props.payload],
  );
  if (!props.active || filtered.length === 0) return null;
  return <ChartTooltipContent {...props} payload={filtered} />;
}

interface UsageTrendDataTableProps {
  caption: string;
  dateHeader: string;
  totalTokensHeader: string;
  costHeader: string;
  tokensUnit: string;
  unknownCostLabel: string;
  series: readonly TrendSeriesSpec[];
  chartData: readonly DailyModelTrendDatum[];
}

// Renders a visually hidden semantic data table exposing daily token and cost values to assistive technologies.
function UsageTrendDataTable({
  caption,
  dateHeader,
  totalTokensHeader,
  costHeader,
  tokensUnit,
  unknownCostLabel,
  series,
  chartData,
}: UsageTrendDataTableProps) {
  return (
    <div className="sr-only">
      <table className="sr-only" data-testid="usage-trend-data-table">
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{dateHeader}</th>
            <th scope="col">{totalTokensHeader}</th>
            <th scope="col">{costHeader}</th>
            {series.map((s) => (
              <th key={s.key} scope="col">
                {s.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {chartData.map((datum) => (
            <tr key={datum.date}>
              <th scope="row">{datum.date}</th>
              <td>{`${formatCompactTokens(datum.totalTokens)} ${tokensUnit}`}</td>
              <td>
                {formatEstimatedAwareUsageUsd(
                  datum.costNanodollars,
                  datum.costConfidence,
                  unknownCostLabel,
                )}
              </td>
              {series.map((s) => (
                <td key={s.key}>
                  {`${formatCompactTokens(Number(datum[s.key] ?? 0))} ${tokensUnit}`}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Renders a responsive smooth multi-model daily token line chart with an inline dot legend.
export default function UsageTrendChart({
  points,
  models,
  dateRange,
  anchorDate,
}: UsageTrendChartProps) {
  const { t, i18n } = useTranslation();
  const prefersReducedMotion = Boolean(useReducedMotion());
  const unknownModelLabel = t("usage.unknownModel");
  const unknownCostLabel = t("usage.confidenceUnknown");
  const tokensUnit = t("usage.tokensUnit");
  const locale = i18n.language || "en-US";

  const { series, chartConfig, chartData, maxSeriesTokens } = useMemo(
    () =>
      buildDailyModelTrendViewModel({
        points,
        models,
        dateRange,
        locale,
        unknownModelLabel,
        anchorDate,
      }),
    [points, models, dateRange, locale, unknownModelLabel, anchorDate],
  );

  const formatLabel = useCallback(
    (_label: unknown, payload: readonly { payload?: unknown }[]) => {
      const datum = payload[0]?.payload as DailyModelTrendDatum | undefined;
      if (!datum) return "";
      const base = `${datum.date} · ${formatCompactTokens(datum.totalTokens)} ${tokensUnit}`;
      const usd = formatEstimatedAwareUsageUsd(
        datum.costNanodollars,
        datum.costConfidence,
        unknownCostLabel,
      );
      return `${base} · ${usd}`;
    },
    [tokensUnit, unknownCostLabel],
  );

  const formatItem = useCallback(
    (value: unknown, name: unknown, item: { color?: string }) => {
      const key = String(name);
      const entry = chartConfig[key];
      return (
        <>
          <span
            className="size-2 shrink-0 self-center rounded-full"
            style={{ backgroundColor: item.color ?? `var(--color-${key})` }}
          />
          <div className="flex flex-1 items-center justify-between gap-4 leading-none">
            <span className="truncate text-muted-foreground">
              {entry?.label ?? key}
            </span>
            <span className="font-mono font-medium text-foreground tabular-nums">
              {formatCompactTokens(Number(value ?? 0))}
            </span>
          </div>
        </>
      );
    },
    [chartConfig],
  );

  const tooltipContent = useMemo(
    () => (
      <PositiveOnlyTooltipContent
        indicator="line"
        labelFormatter={formatLabel}
        formatter={formatItem}
        className="border-border bg-popover shadow-md"
      />
    ),
    [formatItem, formatLabel],
  );

  return (
    <div
      className="flex w-full min-w-0 flex-col gap-3"
      data-testid="usage-trend-chart-canvas"
    >
      {series.length > 0 && (
        <ul className="m-0 flex list-none flex-wrap items-center gap-x-4 gap-y-1.5 p-0">
          {series.map((s) => (
            <li key={s.key} className="flex min-w-0 items-center gap-2 text-sm">
              <span
                className="size-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: s.color }}
              />
              <span className="truncate text-muted-foreground">{s.label}</span>
            </li>
          ))}
        </ul>
      )}

      <ChartContainer
        config={chartConfig}
        role="region"
        aria-label={t("usage.trendTitle")}
        className="aspect-auto h-60 w-full min-w-0"
      >
        <LineChart accessibilityLayer data={chartData} margin={CHART_MARGIN}>
          <CartesianGrid vertical={false} strokeDasharray="3 3" />
          <XAxis
            dataKey="label"
            tickLine={false}
            axisLine={false}
            interval="preserveStartEnd"
            minTickGap={8}
            tickMargin={8}
          />
          <YAxis
            width={40}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v) => formatCompactTokens(Number(v ?? 0))}
            domain={[0, Math.max(1, maxSeriesTokens)]}
          />
          <ChartTooltip cursor={false} content={tooltipContent} />
          {series.map((s) => (
            <Line
              key={s.key}
              dataKey={s.key}
              type="monotone"
              stroke={`var(--color-${s.key})`}
              strokeWidth={2}
              dot={chartData.length <= 1 ? { r: 3 } : false}
              activeDot={{ r: 4 }}
              isAnimationActive={!prefersReducedMotion}
            />
          ))}
        </LineChart>
      </ChartContainer>

      <UsageTrendDataTable
        caption={t("usage.trendTitle")}
        dateHeader={t("usage.colDate")}
        totalTokensHeader={t("usage.colTotalTokens")}
        costHeader={t("usage.colCost")}
        tokensUnit={tokensUnit}
        unknownCostLabel={unknownCostLabel}
        series={series}
        chartData={chartData}
      />
    </div>
  );
}
