/**
 * Lazy-loaded Recharts daily token trend chart for Settings -> Usage Stats.
 * Built on CLI-owned shadcn `ChartContainer` primitives and `--chart-1..5` semantic tokens,
 * imported strictly via `React.lazy` from `UsageTrendChartSlot.tsx` to stay out of cold start.
 */
import type { UsageDailyPoint } from "@pamu/contracts";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Bar,
  BarChart,
  type BarShapeProps,
  CartesianGrid,
  Rectangle,
  XAxis,
  YAxis,
} from "recharts";
import {
  type ChartConfig,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import { formatCompactTokens, formatUsageUsd } from "@/lib/format";

export interface UsageTrendChartProps {
  points: readonly UsageDailyPoint[];
}

export type TokenSeriesKey =
  | "input"
  | "output"
  | "cacheRead"
  | "cacheWrite"
  | "reasoning";

export interface UsageTrendDatum {
  date: string;
  label: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  topSeriesKey: TokenSeriesKey | null;
  costNanodollars: number | null;
  confidence: UsageDailyPoint["cost"]["confidence"];
}

interface SeriesSpec {
  key: TokenSeriesKey;
  alwaysShow: boolean;
  color: string;
  labelKey:
    | "usage.bucketInput"
    | "usage.bucketOutput"
    | "usage.bucketCacheRead"
    | "usage.bucketCacheWrite"
    | "usage.bucketReasoning";
}

const SERIES_SPECS: readonly SeriesSpec[] = [
  {
    key: "input",
    alwaysShow: true,
    color: "var(--chart-1)",
    labelKey: "usage.bucketInput",
  },
  {
    key: "output",
    alwaysShow: true,
    color: "var(--chart-2)",
    labelKey: "usage.bucketOutput",
  },
  {
    key: "cacheRead",
    alwaysShow: true,
    color: "var(--chart-3)",
    labelKey: "usage.bucketCacheRead",
  },
  {
    key: "cacheWrite",
    alwaysShow: false,
    color: "var(--chart-4)",
    labelKey: "usage.bucketCacheWrite",
  },
  {
    key: "reasoning",
    alwaysShow: false,
    color: "var(--chart-5)",
    labelKey: "usage.bucketReasoning",
  },
];

const TOP_BAR_RADIUS: [number, number, number, number] = [4, 4, 0, 0];
const FLAT_BAR_RADIUS: [number, number, number, number] = [0, 0, 0, 0];

// Resolves which non-zero stacked token bucket sits at the top of a single day's bar.
function resolveTopSeriesKey(
  values: Record<TokenSeriesKey, number>,
): TokenSeriesKey | null {
  for (let i = SERIES_SPECS.length - 1; i >= 0; i -= 1) {
    const spec = SERIES_SPECS[i];
    if (spec && values[spec.key] > 0) {
      return spec.key;
    }
  }
  return null;
}

// Projects daily usage points into honest 5-bucket chart rows with per-day top-cap metadata.
export function buildUsageTrendChartData(
  points: readonly UsageDailyPoint[],
): UsageTrendDatum[] {
  return points.map((point) => {
    const values: Record<TokenSeriesKey, number> = {
      input: point.tokens.inputTokens,
      output: point.tokens.outputTokens,
      cacheRead: point.tokens.cacheReadTokens,
      cacheWrite: point.tokens.cacheWriteTokens,
      reasoning: point.tokens.reasoningTokens,
    };
    return {
      date: point.date,
      label: point.date.slice(5),
      ...values,
      topSeriesKey: resolveTopSeriesKey(values),
      costNanodollars: point.cost.totalPricedCostNanodollars,
      confidence: point.cost.confidence,
    };
  });
}

// Subscribes to the OS/browser reduced-motion preference so Recharts JS animations disable when requested.
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false,
  );

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(mediaQuery.matches);
    const handleChange = (event: MediaQueryListEvent) => {
      setReduced(event.matches);
    };
    mediaQuery.addEventListener("change", handleChange);
    return () => {
      mediaQuery.removeEventListener("change", handleChange);
    };
  }, []);

  return reduced;
}

// Renders a Recharts Rectangle with rounded top corners strictly for the topmost non-zero stacked segment.
function renderStackedBarShape(seriesKey: TokenSeriesKey) {
  return (props: BarShapeProps) => {
    const { x, y, width, height, fill, payload } = props;
    if (width <= 0 || height <= 0) {
      return <g />;
    }
    const datum = payload as UsageTrendDatum | undefined;
    const isTop = datum?.topSeriesKey === seriesKey;
    return (
      <Rectangle
        x={x}
        y={y}
        width={width}
        height={height}
        fill={fill}
        radius={isTop ? TOP_BAR_RADIUS : FLAT_BAR_RADIUS}
      />
    );
  };
}

// Renders a responsive stacked daily token bar chart built on shadcn ChartContainer and semantic chart tokens.
export default function UsageTrendChart({ points }: UsageTrendChartProps) {
  const { t } = useTranslation();
  const prefersReducedMotion = usePrefersReducedMotion();

  const chartData = useMemo(() => buildUsageTrendChartData(points), [points]);

  const activeSeries = useMemo(
    () =>
      SERIES_SPECS.filter(
        (spec) =>
          spec.alwaysShow || chartData.some((datum) => datum[spec.key] > 0),
      ),
    [chartData],
  );

  const chartConfig = useMemo<ChartConfig>(() => {
    const config: ChartConfig = {};
    for (const spec of activeSeries) {
      config[spec.key] = {
        label: t(spec.labelKey),
        color: spec.color,
      };
    }
    return config;
  }, [activeSeries, t]);

  return (
    <div
      className="flex w-full min-w-0 flex-col"
      data-testid="usage-trend-chart-canvas"
    >
      <ChartContainer
        config={chartConfig}
        role="img"
        aria-label={t("usage.trendTitle")}
        className="aspect-auto h-60 w-full min-w-0"
      >
        <BarChart
          accessibilityLayer
          data={chartData}
          margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
        >
          <CartesianGrid vertical={false} strokeDasharray="3 3" />
          <XAxis dataKey="label" tickLine={false} axisLine={false} />
          <YAxis
            tickFormatter={(value) => formatCompactTokens(Number(value))}
            tickLine={false}
            axisLine={false}
            width={48}
          />
          <ChartTooltip
            cursor={{ fill: "var(--surface-hover)" }}
            content={
              <ChartTooltipContent
                labelFormatter={(_label, payload) => {
                  const datum = payload?.[0]?.payload as
                    | UsageTrendDatum
                    | undefined;
                  if (!datum) return "";
                  const cost = formatUsageUsd(
                    datum.costNanodollars,
                    datum.confidence,
                    t("usage.confidenceUnknown"),
                  );
                  return `${datum.date} · ${cost}`;
                }}
                formatter={(value, name, item) => {
                  const key = String(item.dataKey ?? name);
                  const entry = chartConfig[key];
                  return (
                    <>
                      <span
                        className="size-2 shrink-0 rounded-full"
                        style={{
                          backgroundColor: item.color ?? entry?.color,
                        }}
                      />
                      <div className="flex flex-1 items-center justify-between gap-4 leading-none">
                        <span className="text-muted-foreground">
                          {entry?.label ?? name}
                        </span>
                        <span className="font-mono font-medium text-foreground tabular-nums">
                          {formatCompactTokens(Number(value ?? 0))}
                        </span>
                      </div>
                    </>
                  );
                }}
              />
            }
          />
          <ChartLegend
            verticalAlign="top"
            content={
              <ChartLegendContent className="justify-end pb-2 pt-0 text-xs" />
            }
          />
          {activeSeries.map((spec) => (
            <Bar
              key={spec.key}
              dataKey={spec.key}
              stackId="tokens"
              fill={`var(--color-${spec.key})`}
              isAnimationActive={!prefersReducedMotion}
              shape={renderStackedBarShape(spec.key)}
            />
          ))}
        </BarChart>
      </ChartContainer>
    </div>
  );
}
