/**
 * Pure semantic-token 52-week annual activity heatmap rendered without chart library overhead.
 */
import type { UsageHeatmapDay } from "@pamu/contracts";
import { cn } from "cn";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { formatCompactTokens, formatUsageUsd } from "@/lib/format";
import { buildHeatmapGrid, type HeatmapCell } from "./format";

export interface ActivityHeatmapProps {
  days: readonly UsageHeatmapDay[];
  anchorDate?: Date;
}

const LEVEL_CLASSES: Record<HeatmapCell["level"], string> = {
  0: "bg-surface",
  1: "bg-success-surface",
  2: "bg-success opacity-45",
  3: "bg-success opacity-75",
  4: "bg-success",
};

// Renders the 52-week contribution heatmap with hover tooltips and a Less/More legend.
export function ActivityHeatmap({ days, anchorDate }: ActivityHeatmapProps) {
  const { t } = useTranslation();
  const weeks = useMemo(
    () => buildHeatmapGrid(days, anchorDate),
    [days, anchorDate],
  );
  const unknownLabel = t("usage.confidenceUnknown");

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-panel p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-base font-medium text-foreground">
            {t("usage.heatmapTitle")}
          </h2>
          <p className="text-xs text-muted-foreground">
            {t("usage.heatmapSubtitle")}
          </p>
        </div>
        <div className="flex items-center gap-1.5 text-xs text-subtle-foreground">
          <span>{t("usage.heatmapLess")}</span>
          {([0, 1, 2, 3, 4] as const).map((lvl) => (
            <span
              key={lvl}
              className={cn(
                "inline-block size-2.5 rounded-sm border border-border-subtle",
                LEVEL_CLASSES[lvl],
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
        <div className="overflow-x-auto pb-1">
          <div
            className="inline-flex gap-1"
            role="img"
            aria-label={t("usage.heatmapTitle")}
          >
            {weeks.map((week) => (
              <div key={week[0]?.date ?? "w"} className="flex flex-col gap-1">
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
                        "inline-block size-2.5 rounded-sm border border-border-subtle",
                        LEVEL_CLASSES[cell.level],
                      )}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
