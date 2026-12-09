/**
 * Lazy-loaded Recharts daily token trend chart for Settings -> Usage Stats.
 * Always imported strictly via `React.lazy` from `UsageTrendChartSlot.tsx` so `recharts`
 * (and `decimal.js-light`) never enters the desktop cold-start entry bundle.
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
import { formatCompactTokens } from "./format";

export interface UsageTrendChartProps {
  points: readonly UsageDailyPoint[];
}

// Renders a responsive stacked daily token bar chart styled exclusively with semantic CSS variables.
export default function UsageTrendChart({ points }: UsageTrendChartProps) {
  const { t } = useTranslation();
  const chartData = points.map((p) => ({
    date: p.date.slice(5),
    input: p.tokens.inputTokens,
    output: p.tokens.outputTokens + p.tokens.reasoningTokens,
    cache: p.tokens.cacheReadTokens + p.tokens.cacheWriteTokens,
  }));

  return (
    <div className="h-56 w-full" data-testid="usage-trend-chart-canvas">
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
            dataKey="date"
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
            contentStyle={{
              backgroundColor: "var(--popover)",
              borderColor: "var(--border)",
              borderRadius: "8px",
              color: "var(--popover-foreground)",
              fontSize: "var(--text-ui-sm)",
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
  );
}
