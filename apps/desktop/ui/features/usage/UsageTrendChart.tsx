/**
 * Lazy-loaded Recharts daily token trend chart for Settings -> Usage Stats.
 * Imported strictly via `React.lazy` from `UsageTrendChartSlot.tsx` so `recharts`
 * stays isolated in an async chunk and never enters the desktop cold-start bundle.
 */
import type { UsageDailyPoint } from "@pamu/contracts";
import { useTranslation } from "react-i18next";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { formatCompactTokens, formatUsageUsd } from "@/lib/format";

export interface UsageTrendChartProps {
  points: readonly UsageDailyPoint[];
}

interface ChartDatum {
  date: string;
  label: string;
  input: number;
  output: number;
  cache: number;
  costNanodollars: number | null;
  confidence: UsageDailyPoint["cost"]["confidence"];
}

// Renders a responsive stacked daily token bar chart styled exclusively with semantic CSS tokens.
export default function UsageTrendChart({ points }: UsageTrendChartProps) {
  const { t } = useTranslation();
  const chartData: ChartDatum[] = points.map((p) => ({
    date: p.date,
    label: p.date.slice(5),
    input: p.tokens.inputTokens,
    output: p.tokens.outputTokens + p.tokens.reasoningTokens,
    cache: p.tokens.cacheReadTokens + p.tokens.cacheWriteTokens,
    costNanodollars: p.cost.totalPricedCostNanodollars,
    confidence: p.cost.confidence,
  }));

  return (
    <div
      className="flex w-full flex-col gap-2"
      data-testid="usage-trend-chart-canvas"
    >
      <div className="flex flex-wrap items-center justify-end gap-4 text-ui-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-info" />
          {t("usage.bucketInput")}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-success" />
          {t("usage.bucketOutput")}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-warning" />
          {t("usage.bucketCacheRead")}
        </span>
      </div>

      <div className="h-56 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={chartData}
            margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
          >
            <CartesianGrid
              strokeDasharray="3 3"
              vertical={false}
              stroke="var(--border-subtle)"
            />
            <XAxis
              dataKey="label"
              tick={{
                fontSize: "var(--text-ui-xs)",
                fill: "var(--muted-foreground)",
              }}
              axisLine={{ stroke: "var(--border-subtle)" }}
              tickLine={false}
            />
            <YAxis
              tickFormatter={(v) => formatCompactTokens(Number(v))}
              tick={{
                fontSize: "var(--text-ui-xs)",
                fill: "var(--muted-foreground)",
              }}
              axisLine={false}
              tickLine={false}
              width={48}
            />
            <Tooltip
              cursor={{ fill: "var(--surface-hover)" }}
              contentStyle={{
                backgroundColor: "var(--popover)",
                borderColor: "var(--border)",
                borderRadius: "8px",
                color: "var(--popover-foreground)",
                fontSize: "var(--text-ui-sm)",
              }}
              labelFormatter={(_label, payload) => {
                const datum = payload?.[0]?.payload as ChartDatum | undefined;
                if (!datum) return "";
                const cost = formatUsageUsd(
                  datum.costNanodollars,
                  datum.confidence,
                  t("usage.confidenceUnknown"),
                );
                return `${datum.date} · ${cost}`;
              }}
              formatter={(value) => formatCompactTokens(Number(value ?? 0))}
            />
            <Bar
              dataKey="input"
              name={t("usage.bucketInput")}
              stackId="tokens"
              fill="var(--info)"
              radius={[0, 0, 0, 0]}
            />
            <Bar
              dataKey="output"
              name={t("usage.bucketOutput")}
              stackId="tokens"
              fill="var(--success)"
              radius={[0, 0, 0, 0]}
            />
            <Bar
              dataKey="cache"
              name={t("usage.bucketCacheRead")}
              stackId="tokens"
              fill="var(--warning)"
              radius={[4, 4, 0, 0]}
            />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
