/**
 * Slot rendering the pure `<svg>` daily token trend chart with empty-range fallback.
 */
import type { UsageDailyPoint } from "@pamu/contracts";
import { useTranslation } from "react-i18next";
import UsageTrendChart from "./UsageTrendChart";

export interface UsageTrendChartSlotProps {
  points: readonly UsageDailyPoint[];
}

// Mounts the pure `<svg>` daily trend chart or renders an empty-state placeholder when no points exist.
export function UsageTrendChartSlot({ points }: UsageTrendChartSlotProps) {
  const { t } = useTranslation();

  if (points.length === 0) {
    return (
      <div className="flex h-40 items-center justify-center rounded-lg border border-border-subtle bg-surface px-4 text-ui-sm text-muted-foreground">
        {t("usage.trendEmpty")}
      </div>
    );
  }

  return <UsageTrendChart points={points} />;
}
