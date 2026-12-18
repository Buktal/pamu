/**
 * Single-screen adaptive 52-column annual activity heatmap styled with 5-tier blue `--usage-heatmap-0..4`
 * semantic tokens, rounded-sm square cells, and subtle hover scaling (static under reduced motion).
 */
import type { UsageHeatmapDay } from "@pamu/contracts";
import { cn } from "cn";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { SettingsCard } from "@/components/SettingsLayout";
import { formatCompactTokens, formatUsageUsd } from "@/lib/format";
import { buildHeatmapGrid, type HeatmapCell } from "./format";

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

// Renders the single-screen 52-column blue contribution heatmap with tooltips and Less/More legend.
export function ActivityHeatmap({ days, anchorDate }: ActivityHeatmapProps) {
  const { t } = useTranslation();
  const weeks = useMemo(
    () => buildHeatmapGrid(days, anchorDate),
    [days, anchorDate],
  );
  const unknownLabel = t("usage.confidenceUnknown");

  return (
    <SettingsCard
      divided={false}
      testId="usage-activity-heatmap"
      className="gap-3 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-base font-semibold text-foreground">
            {t("usage.heatmapTitle")}
          </h2>
          <p className="m-0 text-xs text-muted-foreground">
            {t("usage.heatmapSubtitle")}
          </p>
        </div>
        <div className="flex items-center gap-1.5 text-xs text-subtle-foreground">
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
        <div
          data-testid="usage-heatmap-grid"
          role="img"
          aria-label={t("usage.heatmapTitle")}
          className="grid w-full gap-[3px]"
          style={{
            gridTemplateColumns: `repeat(${Math.max(weeks.length, 52)}, minmax(0, 1fr))`,
          }}
        >
          {weeks.map((week, weekIdx) => (
            <div
              key={week[0]?.date ?? `w-${weekIdx}`}
              className="flex flex-col gap-[3px]"
            >
              {week.map((cell) => {
                const costLabel = formatUsageUsd(
                  cell.totalPricedCostNanodollars,
                  cell.costConfidence,
                  unknownLabel,
                );
                const title = `${cell.date} · ${cell.turns} ${t("usage.colTurns")} · ${formatCompactTokens(cell.totalTokens)} ${t("usage.heatmapTokensUnit")} · ${costLabel}`;
                return (
                  <span
                    key={cell.date}
                    title={title}
                    data-level={cell.level}
                    className={cn(
                      "block aspect-square w-full rounded-sm transition-transform duration-150 hover:scale-125 motion-reduce:transition-none motion-reduce:hover:scale-100",
                      HEATMAP_LEVEL_CLASSES[cell.level],
                    )}
                  />
                );
              })}
            </div>
          ))}
        </div>
      )}
    </SettingsCard>
  );
}
