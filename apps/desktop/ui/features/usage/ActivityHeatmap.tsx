/**
 * Single-screen adaptive 52-column annual activity heatmap styled with 5-tier blue `--usage-heatmap-0..4`
 * semantic tokens, rounded-sm square cells, and subtle hover scaling (static under reduced motion).
 */
import type { UsageHeatmapDay } from "@pamu/contracts";
import { cn } from "cn";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AppTooltipContent } from "@/components/Overlays";
import { Tooltip, TooltipTrigger } from "@/components/ui/tooltip";
import { formatCompactTokens, formatUsageUsd } from "@/lib/usageFormat";
import {
  buildHeatmapGrid,
  buildHeatmapMonthSpans,
  type HeatmapCell,
} from "./heatmapModel";

export interface ActivityHeatmapProps {
  days: readonly UsageHeatmapDay[];
  anchorDate?: Date;
}

export const HEATMAP_LEVEL_CLASSES: Record<HeatmapCell["level"], string> = {
  0: "bg-usage-heatmap-0",
  1: "bg-usage-heatmap-1",
  2: "bg-usage-heatmap-2",
  3: "bg-usage-heatmap-3",
  4: "bg-usage-heatmap-4",
};

// Renders the single-screen 52-column blue contribution heatmap with tooltips, month axis, and Less/More legend.
export function ActivityHeatmap({ days, anchorDate }: ActivityHeatmapProps) {
  const { t, i18n } = useTranslation();
  const weeks = useMemo(
    () => buildHeatmapGrid(days, anchorDate),
    [days, anchorDate],
  );
  const monthLabels = useMemo(
    () => buildHeatmapMonthSpans(weeks, i18n.language || "en-US"),
    [i18n.language, weeks],
  );
  const unknownLabel = t("usage.confidenceUnknown");
  const columnCount = Math.max(weeks.length, 52);

  return (
    <section
      data-testid="usage-activity-heatmap"
      className="flex flex-col gap-3 rounded-xl bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-base font-medium text-foreground">
            {t("usage.heatmapTitle")}
          </h2>
          <p className="m-0 text-sm text-muted-foreground">
            {t("usage.heatmapSubtitle")}
          </p>
        </div>
        <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <span>{t("usage.heatmapLess")}</span>
          {([0, 1, 2, 3, 4] as const).map((lvl) => (
            <span
              key={lvl}
              className={cn(
                "inline-block size-2.5 rounded-sm",
                HEATMAP_LEVEL_CLASSES[lvl],
              )}
            />
          ))}
          <span>{t("usage.heatmapMore")}</span>
        </div>
      </div>

      {days.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          {t("usage.heatmapEmpty")}
        </p>
      ) : (
        <div>
          <div
            data-testid="usage-heatmap-grid"
            role="img"
            aria-label={t("usage.heatmapTitle")}
            className="grid w-full gap-x-0.5"
            style={{
              gridTemplateColumns: `repeat(${columnCount}, minmax(0, 1fr))`,
            }}
          >
            {weeks.map((week, weekIdx) => (
              <div
                key={week[0]?.date ?? `w-${weekIdx}`}
                className="flex min-w-0 flex-col gap-1"
              >
                {week.map((cell) => {
                  const costLabel = formatUsageUsd(
                    cell.totalPricedCostNanodollars,
                    cell.costConfidence,
                    unknownLabel,
                  );
                  const title = `${cell.date} · ${cell.turns} ${t("usage.colTurns")} · ${formatCompactTokens(cell.totalTokens)} ${t("usage.heatmapTokensUnit")} · ${costLabel}`;
                  return (
                    <Tooltip key={cell.date}>
                      <TooltipTrigger
                        render={
                          <span
                            title={title}
                            data-level={cell.level}
                            className={cn(
                              "block aspect-square w-full min-w-0 rounded-sm border transition-transform duration-150 hover:scale-110 hover:border-border-hover motion-reduce:transition-none motion-reduce:hover:scale-100",
                              cell.level > 0
                                ? "border-border"
                                : "border-transparent",
                              HEATMAP_LEVEL_CLASSES[cell.level],
                            )}
                          />
                        }
                      />
                      <AppTooltipContent side="top">
                        <span className="text-sm">{title}</span>
                      </AppTooltipContent>
                    </Tooltip>
                  );
                })}
              </div>
            ))}
          </div>

          <div
            className="mt-3 grid w-full gap-x-0.5"
            style={{
              gridTemplateColumns: `repeat(${columnCount}, minmax(0, 1fr))`,
            }}
          >
            {monthLabels.map((item) => (
              <div
                key={item.key}
                className="min-w-0 truncate text-sm text-muted-foreground"
                style={{ gridColumn: `span ${item.span}` }}
              >
                {item.label}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
