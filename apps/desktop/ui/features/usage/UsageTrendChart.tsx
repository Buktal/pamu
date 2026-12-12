/**
 * Pure `<svg>` stacked daily token trend chart with hover/focus tooltip for Settings -> Usage Stats.
 * Styled exclusively with semantic CSS tokens from `App.css` with zero third-party chart libraries.
 */
import type { UsageDailyPoint } from "@pamu/contracts";
import { useState } from "react";
import { useTranslation } from "react-i18next";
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
  total: number;
  costNanodollars: number | null;
  confidence: UsageDailyPoint["cost"]["confidence"];
}

const VIEW_WIDTH = 640;
const VIEW_HEIGHT = 200;
const PAD_LEFT = 48;
const PAD_RIGHT = 12;
const PAD_TOP = 12;
const PAD_BOTTOM = 28;
const PLOT_WIDTH = VIEW_WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_HEIGHT = VIEW_HEIGHT - PAD_TOP - PAD_BOTTOM;
const Y_TICK_RATIOS = [0, 0.25, 0.5, 0.75, 1] as const;

// Builds a clean ceiling value for the Y-axis so stacked bars have legible headroom.
function computeYAxisMax(maxValue: number): number {
  if (maxValue <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(maxValue));
  const normalized = maxValue / magnitude;
  const step =
    normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return step * magnitude;
}

// Renders a responsive pure `<svg>` stacked daily token bar chart with an accessible hover/focus tooltip.
export default function UsageTrendChart({ points }: UsageTrendChartProps) {
  const { t } = useTranslation();
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const data: ChartDatum[] = points.map((p) => {
    const input = p.tokens.inputTokens;
    const output = p.tokens.outputTokens + p.tokens.reasoningTokens;
    const cache = p.tokens.cacheReadTokens + p.tokens.cacheWriteTokens;
    return {
      date: p.date,
      label: p.date.slice(5),
      input,
      output,
      cache,
      total: input + output + cache,
      costNanodollars: p.cost.totalPricedCostNanodollars,
      confidence: p.cost.confidence,
    };
  });

  const maxTotal = data.reduce((acc, d) => Math.max(acc, d.total), 0);
  const yMax = computeYAxisMax(maxTotal);
  const slotWidth = PLOT_WIDTH / Math.max(data.length, 1);
  const barWidth = Math.max(4, Math.min(32, slotWidth * 0.62));
  const xLabelStride = Math.max(1, Math.ceil(data.length / 8));
  const activeDatum =
    activeIndex !== null && activeIndex >= 0 && activeIndex < data.length
      ? data[activeIndex]
      : null;

  return (
    <div
      className="relative flex w-full flex-col gap-2"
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

      <div className="relative h-52 w-full">
        <svg
          viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
          className="h-full w-full overflow-visible select-none"
          role="img"
          aria-label={t("usage.trendTitle")}
        >
          {Y_TICK_RATIOS.map((ratio) => {
            const y = PAD_TOP + PLOT_HEIGHT * (1 - ratio);
            const value = Math.round(yMax * ratio);
            return (
              <g key={ratio}>
                <line
                  x1={PAD_LEFT}
                  y1={y}
                  x2={VIEW_WIDTH - PAD_RIGHT}
                  y2={y}
                  stroke="var(--border-subtle)"
                  strokeDasharray={ratio === 0 ? undefined : "3 3"}
                />
                <text
                  x={PAD_LEFT - 8}
                  y={y + 3}
                  textAnchor="end"
                  fill="var(--muted-foreground)"
                  style={{ fontSize: "var(--text-ui-xs)" }}
                >
                  {formatCompactTokens(value)}
                </text>
              </g>
            );
          })}

          {data.map((datum, idx) => {
            const slotX = PAD_LEFT + idx * slotWidth;
            const barX = slotX + (slotWidth - barWidth) / 2;
            const inputH = (datum.input / yMax) * PLOT_HEIGHT;
            const outputH = (datum.output / yMax) * PLOT_HEIGHT;
            const cacheH = (datum.cache / yMax) * PLOT_HEIGHT;
            const baseY = PAD_TOP + PLOT_HEIGHT;
            const inputY = baseY - inputH;
            const outputY = inputY - outputH;
            const cacheY = outputY - cacheH;
            const isActive = activeIndex === idx;
            const showLabel =
              idx % xLabelStride === 0 || idx === data.length - 1;

            return (
              <g key={datum.date} data-testid={`usage-trend-bar-${datum.date}`}>
                <rect
                  x={slotX}
                  y={PAD_TOP}
                  width={slotWidth}
                  height={PLOT_HEIGHT}
                  fill={isActive ? "var(--surface-hover)" : "transparent"}
                  rx={4}
                />
                {inputH > 0 && (
                  <rect
                    x={barX}
                    y={inputY}
                    width={barWidth}
                    height={inputH}
                    fill="var(--info)"
                  />
                )}
                {outputH > 0 && (
                  <rect
                    x={barX}
                    y={outputY}
                    width={barWidth}
                    height={outputH}
                    fill="var(--success)"
                  />
                )}
                {cacheH > 0 && (
                  <rect
                    x={barX}
                    y={cacheY}
                    width={barWidth}
                    height={cacheH}
                    fill="var(--warning)"
                    rx={2}
                  />
                )}
                {showLabel && (
                  <text
                    x={slotX + slotWidth / 2}
                    y={VIEW_HEIGHT - 8}
                    textAnchor="middle"
                    fill="var(--muted-foreground)"
                    style={{ fontSize: "var(--text-ui-xs)" }}
                  >
                    {datum.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>

        <div
          className="absolute inset-0 flex"
          style={{
            left: `${(PAD_LEFT / VIEW_WIDTH) * 100}%`,
            right: `${(PAD_RIGHT / VIEW_WIDTH) * 100}%`,
            top: `${(PAD_TOP / VIEW_HEIGHT) * 100}%`,
            bottom: `${(PAD_BOTTOM / VIEW_HEIGHT) * 100}%`,
          }}
        >
          {data.map((datum, idx) => (
            <button
              key={datum.date}
              type="button"
              aria-label={`${datum.date}: ${formatCompactTokens(datum.total)}`}
              className="h-full flex-1 cursor-pointer bg-transparent focus-visible:outline focus-visible:outline-ring"
              onMouseEnter={() => setActiveIndex(idx)}
              onMouseLeave={() => setActiveIndex(null)}
              onFocus={() => setActiveIndex(idx)}
              onBlur={() => setActiveIndex(null)}
            />
          ))}
        </div>
      </div>

      {activeDatum && activeIndex !== null && (
        <div
          role="tooltip"
          data-testid="usage-trend-tooltip"
          className="pointer-events-none absolute top-7 z-10 min-w-44 rounded-lg border border-border bg-popover px-3 py-2 text-ui-xs text-popover-foreground shadow-sm"
          style={{
            left: `${Math.min(72, Math.max(4, ((activeIndex + 0.5) / data.length) * 100 - 14))}%`,
          }}
        >
          <div className="mb-1 flex items-center justify-between gap-3 font-medium text-foreground">
            <span className="font-mono tabular-nums">{activeDatum.date}</span>
            <span className="font-mono tabular-nums">
              {formatUsageUsd(
                activeDatum.costNanodollars,
                activeDatum.confidence,
                t("usage.confidenceUnknown"),
              )}
            </span>
          </div>
          <div className="flex flex-col gap-0.5 text-muted-foreground">
            <div className="flex items-center justify-between gap-3">
              <span>{t("usage.bucketInput")}</span>
              <span className="font-mono tabular-nums text-foreground">
                {formatCompactTokens(activeDatum.input)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span>{t("usage.bucketOutput")}</span>
              <span className="font-mono tabular-nums text-foreground">
                {formatCompactTokens(activeDatum.output)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span>{t("usage.bucketCacheRead")}</span>
              <span className="font-mono tabular-nums text-foreground">
                {formatCompactTokens(activeDatum.cache)}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
