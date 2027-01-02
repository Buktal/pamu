/**
 * Unit tests for Settings -> Usage UI (`features/usage`),
 * covering formatters, lifetime streak metrics, 3-state cost honesty, 52-column multi-mode
 * heatmap, continuous multi-model trend chart, Top-5+Other donut distribution chart,
 * single-purpose Usage navigation, and SettingsSidebar keyword search.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  PRICING_CATALOG_TTL_SECS,
  type PricingSyncStatus,
  type UsageCostSummary,
  type UsageDashboardSnapshot,
} from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import { ActivityHeatmap } from "@/features/usage/ActivityHeatmap";
import {
  buildHeatmapDisplayColumns,
  buildHeatmapGrid,
  findLastInteractiveHeatmapCell,
  resolveHeatmapKeyMove,
} from "@/features/usage/heatmapModel";
import { UsageDashboardBody } from "@/features/usage/UsageDashboardBody";
import { UsageDistributionChartSlot } from "@/features/usage/UsageDistributionChartSlot";
import {
  refreshUsageDashboard,
  retryModelPricingSync,
  shouldSyncModelPricingOnRefresh,
} from "@/features/usage/UsageStatsSection";
import { UsageTrendChartSlot } from "@/features/usage/UsageTrendChartSlot";
import {
  buildDailyModelTrendViewModel,
  buildUsageDistributionViewModel,
  countDistinctActiveAgents,
  filterPositiveTooltipPayload,
} from "@/features/usage/usageChartModel";
import {
  computeLifetimeActivityMetrics,
  formatEstimatedAwareUsageUsd,
  mergeLifetimeDailyTokens,
} from "@/features/usage/usageFormatters";
import i18n from "@/i18n";
import {
  formatCompactTokens,
  formatCountdownMs,
  formatPercent,
  formatUsageUsd,
  resolveRemainingRateLimitMs,
} from "@/lib/format";
import {
  resolveExistingWorkspaceId,
  usageQueryKey,
  useNavigationStore,
} from "@/state";

function makeCost(overrides: Partial<UsageCostSummary> = {}): UsageCostSummary {
  return {
    confidence: "estimated",
    knownCostNanodollars: 425_000_000,
    estimatedCostNanodollars: 1_000_000_000,
    totalPricedCostNanodollars: 1_425_000_000,
    cacheSavingsNanodollars: 310_000_000,
    knownCostTurns: 2,
    estimatedCostTurns: 4,
    unknownCostTurns: 1,
    ...overrides,
  };
}

function makeDashboard(
  overrides: Partial<UsageDashboardSnapshot> = {},
): UsageDashboardSnapshot {
  return {
    dateRange: "7d",
    workspaceId: null,
    summary: {
      tokens: {
        inputTokens: 120_000,
        outputTokens: 30_000,
        cacheReadTokens: 80_000,
        cacheWriteTokens: 10_000,
        reasoningTokens: 5_000,
        totalTokens: 245_000,
      },
      cost: makeCost(),
      totalTurns: 7,
      activeDays: 3,
      cacheHitRate: 0.4,
      activeModels: 2,
      activeProviders: 2,
      durationMsSum: 14_000,
    },
    heatmapDays: [
      {
        date: "2026-12-07",
        totalTokens: 245_000,
        totalPricedCostNanodollars: 1_425_000_000,
        costConfidence: "estimated",
        turns: 7,
      },
    ],
    dailySeries: [
      {
        date: "2026-12-07",
        tokens: {
          inputTokens: 120_000,
          outputTokens: 30_000,
          cacheReadTokens: 80_000,
          cacheWriteTokens: 10_000,
          reasoningTokens: 5_000,
          totalTokens: 245_000,
        },
        cost: makeCost(),
        turns: 7,
        models: [
          { modelId: "claude-sonnet-4-6", totalTokens: 210_000 },
          { modelId: "codex-mini", totalTokens: 35_000 },
        ],
      },
    ],
    providers: [
      {
        provider: "claude",
        instanceId: "claude",
        tokens: {
          inputTokens: 100_000,
          outputTokens: 20_000,
          cacheReadTokens: 80_000,
          cacheWriteTokens: 10_000,
          reasoningTokens: 0,
          totalTokens: 210_000,
        },
        cost: makeCost({
          confidence: "known",
          knownCostNanodollars: 1_425_000_000,
          estimatedCostNanodollars: 0,
          knownCostTurns: 5,
          estimatedCostTurns: 0,
          unknownCostTurns: 0,
        }),
        turns: 5,
        cacheHitRate: 0.44,
      },
      {
        provider: "codex",
        instanceId: null,
        tokens: {
          inputTokens: 20_000,
          outputTokens: 10_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 5_000,
          totalTokens: 35_000,
        },
        cost: makeCost({
          confidence: "unknown",
          knownCostNanodollars: 0,
          estimatedCostNanodollars: 0,
          totalPricedCostNanodollars: null,
          cacheSavingsNanodollars: 0,
          knownCostTurns: 0,
          estimatedCostTurns: 0,
          unknownCostTurns: 2,
        }),
        turns: 2,
        cacheHitRate: 0,
      },
    ],
    models: [
      {
        modelId: "claude-sonnet-4-6",
        provider: "claude",
        tokens: {
          inputTokens: 100_000,
          outputTokens: 20_000,
          cacheReadTokens: 80_000,
          cacheWriteTokens: 10_000,
          reasoningTokens: 0,
          totalTokens: 210_000,
        },
        cost: makeCost({
          confidence: "known",
          knownCostNanodollars: 1_425_000_000,
          estimatedCostNanodollars: 0,
          knownCostTurns: 5,
          estimatedCostTurns: 0,
          unknownCostTurns: 0,
        }),
        turns: 5,
        tokenShare: 0.857,
        cacheHitRate: 0.44,
      },
      {
        modelId: "codex-mini",
        provider: "codex",
        tokens: {
          inputTokens: 20_000,
          outputTokens: 10_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 5_000,
          totalTokens: 35_000,
        },
        cost: makeCost({
          confidence: "unknown",
          knownCostNanodollars: 0,
          estimatedCostNanodollars: 0,
          totalPricedCostNanodollars: null,
          cacheSavingsNanodollars: 0,
          knownCostTurns: 0,
          estimatedCostTurns: 0,
          unknownCostTurns: 2,
        }),
        turns: 2,
        tokenShare: 0.143,
        cacheHitRate: 0,
      },
    ],
    threads: [],
    pricingStatus: {
      syncedAtMs: 1_765_000_000_000,
      modelCount: 420,
      sourceUrl: "https://example.invalid/pricing.json",
      usingCachedFallback: false,
      cooldownUntilMs: null,
      lastError: null,
    },
    rawRecordCount: 7,
    rollupRowCount: 2,
    ...overrides,
  };
}

async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));
}

afterEach(() => {
  useNavigationStore.setState(useNavigationStore.getInitialState(), true);
});

describe("usage formatters, streaks, and 3-state cost honesty", () => {
  test("formats compact tokens, percentages, and 3-state USD without faking $0 on unknown", () => {
    expect(formatCompactTokens(0)).toBe("0");
    expect(formatCompactTokens(950)).toBe("950");
    expect(formatCompactTokens(1_500)).toBe("1.5K");
    expect(formatCompactTokens(2_450_000)).toBe("2.45M");
    expect(formatPercent(0.456)).toBe("46%");

    expect(formatUsageUsd(1_234_500_000, "known", "Unknown")).toBe("$1.23");
    expect(formatUsageUsd(4_200_000, "known", "Unknown")).toBe("$0.0042");
    expect(formatUsageUsd(1_500_000_000, "estimated", "Unknown")).toBe("$1.50");
    expect(formatUsageUsd(0, "unknown", "Unknown")).toBe("Unknown");
    expect(formatUsageUsd(99_000_000_000, "unknown", "未知")).toBe("未知");
    expect(
      formatEstimatedAwareUsageUsd(1_234_500_000, "known", "Unknown"),
    ).toBe("$1.23");
    expect(
      formatEstimatedAwareUsageUsd(1_500_000_000, "estimated", "Unknown"),
    ).toBe("~$1.50");
    expect(formatEstimatedAwareUsageUsd(0, "unknown", "Unknown")).toBe(
      "Unknown",
    );
  });

  test("computes rate-limit countdowns, lifetime streaks, and multi-mode 52-column heatmaps", () => {
    expect(resolveRemainingRateLimitMs(20_000, null, 15_000)).toBe(5_000);
    expect(resolveRemainingRateLimitMs(10_000, null, 15_000)).toBe(0);
    expect(resolveRemainingRateLimitMs(null, 90_000, 15_000)).toBe(90_000);
    expect(resolveRemainingRateLimitMs(null, 90_000, 25_000, 15_000)).toBe(
      80_000,
    );
    expect(resolveRemainingRateLimitMs(null, 90_000, 120_000, 15_000)).toBe(0);
    expect(formatCountdownMs(45_000)).toBe("45s");
    expect(formatCountdownMs(185_000)).toBe("3m 5s");
    expect(formatCountdownMs(3_720_000)).toBe("1h 2m");

    const sampleDays = [
      {
        date: "2026-12-01",
        totalTokens: 10_000,
        totalPricedCostNanodollars: null,
        costConfidence: "unknown" as const,
        turns: 1,
      },
      {
        date: "2026-12-02",
        totalTokens: 15_000,
        totalPricedCostNanodollars: null,
        costConfidence: "unknown" as const,
        turns: 1,
      },
      {
        date: "2026-12-03",
        totalTokens: 12_000,
        totalPricedCostNanodollars: null,
        costConfidence: "unknown" as const,
        turns: 1,
      },
      {
        date: "2026-12-06",
        totalTokens: 20_000,
        totalPricedCostNanodollars: 100_000_000,
        costConfidence: "known" as const,
        turns: 1,
      },
      {
        date: "2026-12-07",
        totalTokens: 100_000,
        totalPricedCostNanodollars: 500_000_000,
        costConfidence: "estimated" as const,
        turns: 4,
      },
    ];
    const anchor = new Date(Date.UTC(2026, 11, 7));
    expect(computeLifetimeActivityMetrics(sampleDays, anchor)).toEqual({
      peakDayTokens: 100_000,
      peakDayDate: "2026-12-07",
      currentStreakDays: 2,
      longestStreakDays: 3,
    });

    const grid = buildHeatmapGrid(sampleDays, anchor);
    expect(grid.length).toBeGreaterThanOrEqual(52);
    const flat = grid.flat();
    expect(flat.find((c) => c.date === "2026-12-07")?.level).toBe(4);
    expect(flat.find((c) => c.date === "2026-12-06")?.level).toBe(2);

    const dailyCols = buildHeatmapDisplayColumns(grid, "daily");
    const weeklyCols = buildHeatmapDisplayColumns(grid, "weekly");
    const cumCols = buildHeatmapDisplayColumns(grid, "cumulative");
    expect(dailyCols).toHaveLength(52);
    expect(weeklyCols).toHaveLength(52);
    expect(cumCols).toHaveLength(52);
    // Cumulative totals must be monotonically non-decreasing.
    for (let i = 1; i < cumCols.length; i += 1) {
      const curr = cumCols[i];
      const prev = cumCols[i - 1];
      expect(curr).toBeDefined();
      expect(prev).toBeDefined();
      if (curr && prev) {
        expect(curr.totalTokens).toBeGreaterThanOrEqual(prev.totalTokens);
      }
    }
    // Weekly peak column fills from the bottom row upward.
    const lastWeek = weeklyCols[51];
    expect(lastWeek?.cells[6]?.hasUsage).toBe(true);
    expect(lastWeek?.cells[6]?.columnHover).toBe(true);
  });
});

describe("chart view models (trend lines & donut distribution)", () => {
  test("zero-fills continuous 7d/30d trend dates, aligns top-6 colors, and filters zero tooltip entries", () => {
    const dash = makeDashboard();
    const vm7 = buildDailyModelTrendViewModel({
      points: dash.dailySeries,
      models: dash.models,
      dateRange: "7d",
      locale: "en-US",
      unknownModelLabel: "Unknown model",
      anchorDate: new Date(Date.UTC(2026, 11, 7)),
    });
    expect(vm7.chartData).toHaveLength(7);
    expect(vm7.chartData[0]?.date).toBe("2026-12-01");
    expect(vm7.chartData[0]?.model0).toBe(0);
    expect(vm7.chartData[6]?.date).toBe("2026-12-07");
    expect(vm7.chartData[6]?.model0).toBe(210_000);
    expect(vm7.chartData[6]?.model1).toBe(35_000);
    expect(vm7.maxSeriesTokens).toBe(210_000);
    expect(vm7.series[0]?.color).toBe("var(--chart-1)");
    expect(vm7.series[1]?.color).toBe("var(--chart-2)");

    const vm30 = buildDailyModelTrendViewModel({
      points: dash.dailySeries,
      models: dash.models,
      dateRange: "30d",
      locale: "en-US",
      unknownModelLabel: "Unknown model",
      anchorDate: new Date(Date.UTC(2026, 11, 7)),
    });
    expect(vm30.chartData).toHaveLength(30);

    expect(
      filterPositiveTooltipPayload([
        { value: 0 },
        { value: 42 },
        { value: -1 },
        { value: Number.NaN },
      ]),
    ).toEqual([{ value: 42 }]);

    const vmAllSingle = buildDailyModelTrendViewModel({
      points: dash.dailySeries,
      models: dash.models,
      dateRange: "all",
      locale: "en-US",
      unknownModelLabel: "Unknown model",
    });
    expect(vmAllSingle.chartData).toHaveLength(7);
    expect(vmAllSingle.chartData[0]?.date).toBe("2026-12-01");
    expect(vmAllSingle.chartData[6]?.date).toBe("2026-12-07");

    const firstDailyPoint = dash.dailySeries[0];
    expect(firstDailyPoint).toBeDefined();
    const vmAllGap = buildDailyModelTrendViewModel({
      points: firstDailyPoint
        ? [
            { ...firstDailyPoint, date: "2026-12-01" },
            { ...firstDailyPoint, date: "2026-12-04" },
          ]
        : [],
      models: dash.models,
      dateRange: "all",
      locale: "en-US",
      unknownModelLabel: "Unknown model",
    });
    expect(vmAllGap.chartData.map((row) => row.date)).toEqual([
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
    ]);
    expect(vmAllGap.chartData[1]?.totalTokens).toBe(0);
    expect(vmAllGap.chartData[2]?.totalTokens).toBe(0);
  });

  test("merges Top-5 + Other slices and preserves honest 3-state cost aggregation", () => {
    const baseTokens = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 100,
    };
    const models = Array.from({ length: 7 }, (_, idx) => ({
      modelId: `model-${idx + 1}`,
      provider: "claude",
      turns: 1,
      tokenShare: 1 / 7,
      cacheHitRate: 0,
      tokens: { ...baseTokens, totalTokens: (7 - idx) * 100 },
      cost: makeCost({
        confidence: idx < 5 ? "known" : "unknown",
        knownCostNanodollars: idx < 5 ? 100_000_000 : 0,
        estimatedCostNanodollars: 0,
        totalPricedCostNanodollars: idx < 5 ? 100_000_000 : null,
        knownCostTurns: idx < 5 ? 1 : 0,
        estimatedCostTurns: 0,
        unknownCostTurns: idx < 5 ? 0 : 1,
      }),
    }));

    const dist = buildUsageDistributionViewModel({
      models,
      providers: [],
      dimension: "model",
      unknownModelLabel: "Unknown model",
      otherLabel: "Other models",
    });
    expect(dist.slices).toHaveLength(6);
    expect(dist.slices[5]?.label).toBe("Other models");
    expect(dist.slices[5]?.totalTokens).toBe(300);
    expect(dist.slices[5]?.costConfidence).toBe("unknown");
    expect(dist.slices[5]?.totalPricedCostNanodollars).toBeNull();
    expect(dist.slices[0]?.color).toBe("var(--chart-1)");
  });

  test("distinguishes multiple instances of the same provider and reuses canonical provider labels", () => {
    const baseTokens = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 100,
    };
    const providers = [
      {
        provider: "claude",
        instanceId: "claude-personal",
        turns: 1,
        cacheHitRate: 0,
        tokens: { ...baseTokens, totalTokens: 300 },
        cost: makeCost(),
      },
      {
        provider: "claude",
        instanceId: "claude-work",
        turns: 1,
        cacheHitRate: 0,
        tokens: { ...baseTokens, totalTokens: 200 },
        cost: makeCost(),
      },
      {
        provider: "antigravity",
        instanceId: "agy-main",
        turns: 1,
        cacheHitRate: 0,
        tokens: { ...baseTokens, totalTokens: 100 },
        cost: makeCost(),
      },
      {
        provider: "acp",
        instanceId: "acp-main",
        turns: 1,
        cacheHitRate: 0,
        tokens: { ...baseTokens, totalTokens: 50 },
        cost: makeCost(),
      },
    ];
    expect(countDistinctActiveAgents(providers)).toBe(4);
    const dist = buildUsageDistributionViewModel({
      models: [],
      providers,
      dimension: "provider",
      unknownModelLabel: "Unknown model",
      otherLabel: "Other agents",
    });
    expect(dist.slices.map((s) => s.label)).toEqual([
      "Claude Code (claude-personal)",
      "Claude Code (claude-work)",
      "Google Antigravity",
      "Generic ACP",
    ]);
  });

  test("merges >365d lifetime dailySeries entries beyond clamped heatmapDays", () => {
    const merged = mergeLifetimeDailyTokens(
      [
        {
          date: "2024-05-01",
          tokens: { totalTokens: 900_000 },
        },
        {
          date: "2026-12-07",
          tokens: { totalTokens: 100_000 },
        },
      ],
      [
        {
          date: "2026-12-07",
          totalTokens: 120_000,
        },
      ],
    );
    const metrics = computeLifetimeActivityMetrics(
      merged,
      new Date(Date.UTC(2026, 11, 7)),
    );
    expect(metrics.peakDayTokens).toBe(900_000);
    expect(metrics.peakDayDate).toBe("2024-05-01");
  });
});

describe("UsageDashboardBody presentation", () => {
  test("renders 5-metric lifetime strip, heatmap, charts, Refresh button, and omits thread table/reset footer", async () => {
    const html = await renderInLocale(
      "en-US",
      createElement(UsageDashboardBody, {
        snapshot: makeDashboard(),
        dateRange: "7d",
        onDateRangeChange: () => {},
        onRefresh: () => {},
        anchorDate: new Date(Date.UTC(2026, 11, 7)),
      }),
    );

    expect(html).toContain("245.0K");
    expect(html).toContain("$1.43");
    expect(html).toContain("Est. spend");
    expect(html).toContain("40%");
    expect(html).toContain(">3d<");
    expect(html).toContain('data-testid="usage-refresh-button"');
    expect(html).toContain('data-testid="usage-date-range-control"');
    expect(html).toContain('data-testid="usage-distribution-card"');
    expect(html).not.toContain('data-testid="usage-reset-trigger-button"');
    expect(html).not.toContain("All time");
    expect(html).not.toContain("Top Chats");
    expect(html).not.toContain("recent records");
    expect(html).not.toContain("Runtime Status");

    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(UsageDashboardBody, {
        snapshot: makeDashboard(),
        dateRange: "7d",
        onDateRangeChange: () => {},
        onRefresh: () => {},
        anchorDate: new Date(Date.UTC(2026, 11, 7)),
      }),
    );
    expect(zhHtml).toContain("近 7 日");
    expect(zhHtml).toContain("近 30 日");
    expect(zhHtml).toContain("每日 Token 趋势图");
    expect(zhHtml).not.toContain("查看全部时间");
  });

  test("preserves lifetime strip and heatmap when selected time range is empty", async () => {
    const lifetime = makeDashboard();
    const emptyRange = makeDashboard({
      dateRange: "7d",
      dailySeries: [],
      models: [],
      providers: [],
    });
    const html = await renderInLocale(
      "en-US",
      createElement(UsageDashboardBody, {
        lifetimeSnapshot: lifetime,
        snapshot: emptyRange,
        dateRange: "7d",
        onDateRangeChange: () => {},
        onRefresh: () => {},
        anchorDate: new Date(Date.UTC(2026, 11, 7)),
      }),
    );
    expect(html).toContain('data-testid="usage-summary-strip"');
    expect(html).toContain('data-testid="usage-activity-heatmap"');
    expect(html).toContain('data-testid="usage-range-empty-state"');
    expect(html).not.toContain("Show all time");
  });

  test("renders honest Unknown cost instead of $0 when all turns are unpriced", async () => {
    const snapshot = makeDashboard({
      summary: {
        ...makeDashboard().summary,
        cost: makeCost({
          confidence: "unknown",
          knownCostNanodollars: 0,
          estimatedCostNanodollars: 0,
          totalPricedCostNanodollars: null,
          cacheSavingsNanodollars: 0,
          knownCostTurns: 0,
          estimatedCostTurns: 0,
          unknownCostTurns: 3,
        }),
      },
    });
    const html = await renderInLocale(
      "en-US",
      createElement(UsageDashboardBody, {
        snapshot,
        dateRange: "7d",
        onDateRangeChange: () => {},
      }),
    );

    expect(html).toContain(">Unknown<");
    expect(html).not.toContain(">$0.00<");
  });

  test("renders a single dashed EmptyState when lifetime usage has zero activity", async () => {
    const emptySnapshot = makeDashboard({
      summary: {
        tokens: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
        },
        cost: makeCost({
          confidence: "unknown",
          knownCostNanodollars: 0,
          estimatedCostNanodollars: 0,
          totalPricedCostNanodollars: null,
          cacheSavingsNanodollars: 0,
          knownCostTurns: 0,
          estimatedCostTurns: 0,
          unknownCostTurns: 0,
        }),
        totalTurns: 0,
        activeDays: 0,
        cacheHitRate: 0,
        activeModels: 0,
        activeProviders: 0,
        durationMsSum: 0,
      },
      heatmapDays: [],
      dailySeries: [],
      providers: [],
      models: [],
      threads: [],
      rawRecordCount: 0,
      rollupRowCount: 0,
    });
    const html = await renderInLocale(
      "en-US",
      createElement(UsageDashboardBody, {
        snapshot: emptySnapshot,
        dateRange: "7d",
        onDateRangeChange: () => {},
        onRefresh: () => {},
      }),
    );

    expect(html).toContain('data-testid="usage-empty-state"');
    expect(html).toContain("No usage recorded yet");
    expect(html).toContain('data-testid="usage-refresh-button"');
    expect(html).not.toContain('data-testid="usage-summary-strip"');
  });

  test("keeps heatmap roving tabIndex on a real cell across weekdays and prefixes estimated costs with ~", async () => {
    for (const anchor of [
      new Date(Date.UTC(2026, 11, 6)),
      new Date(Date.UTC(2026, 11, 9)),
    ]) {
      const days = [
        {
          date: "2026-12-06",
          totalTokens: 100_000,
          totalPricedCostNanodollars: 1_500_000_000,
          costConfidence: "estimated" as const,
          turns: 2,
        },
        {
          date: "2026-12-05",
          totalTokens: 50_000,
          totalPricedCostNanodollars: 500_000_000,
          costConfidence: "known" as const,
          turns: 1,
        },
      ];
      const html = await renderInLocale(
        "en-US",
        createElement(ActivityHeatmap, { days, anchorDate: anchor }),
      );
      expect(html.match(/tabindex="0"/g)?.length).toBe(1);
      expect(html).toContain("~$1.50");
      expect(html).toContain("· $0.50");

      const cols = buildHeatmapDisplayColumns(
        buildHeatmapGrid(days, anchor),
        "daily",
      );
      const last = findLastInteractiveHeatmapCell(cols);
      expect(cols[last.weekIdx]?.cells[last.dayIdx]?.date).toBeTruthy();
      expect(resolveHeatmapKeyMove(cols, last, "ArrowDown")).toEqual(last);
      expect(resolveHeatmapKeyMove(cols, last, "ArrowRight")).toEqual(last);
      expect(resolveHeatmapKeyMove(cols, last, "End")).toEqual(last);
    }
  });

  test("renders UsageDistributionChartSlot toggle for multiple providers or multiple instances of one provider", async () => {
    const dash = makeDashboard();
    const multiHtml = await renderInLocale(
      "en-US",
      createElement(UsageDistributionChartSlot, {
        models: dash.models,
        providers: dash.providers,
      }),
    );
    expect(multiHtml).toContain(
      'data-testid="usage-distribution-mode-control"',
    );

    const firstModel = dash.models[0];
    const firstProvider = dash.providers[0];
    expect(firstModel).toBeDefined();
    expect(firstProvider).toBeDefined();
    if (firstProvider) {
      const multiInstanceHtml = await renderInLocale(
        "en-US",
        createElement(UsageDistributionChartSlot, {
          models: firstModel ? [firstModel] : [],
          providers: [
            { ...firstProvider, instanceId: "claude-personal" },
            { ...firstProvider, instanceId: "claude-work" },
          ],
        }),
      );
      expect(multiInstanceHtml).toContain(
        'data-testid="usage-distribution-mode-control"',
      );
    }
    const singleHtml = await renderInLocale(
      "en-US",
      createElement(UsageDistributionChartSlot, {
        models: firstModel ? [firstModel] : [],
        providers: firstProvider ? [firstProvider] : [],
      }),
    );
    expect(singleHtml).not.toContain(
      'data-testid="usage-distribution-mode-control"',
    );
  });

  test("renders empty fallback and lazy loading placeholder in UsageTrendChartSlot", async () => {
    const emptyHtml = await renderInLocale(
      "en-US",
      createElement(UsageTrendChartSlot, {
        points: [],
        models: [],
        dateRange: "7d",
      }),
    );
    expect(emptyHtml).toContain(
      "No daily points available in the selected range.",
    );

    const dash = makeDashboard();
    const chartHtml = await renderInLocale(
      "en-US",
      createElement(UsageTrendChartSlot, {
        points: dash.dailySeries,
        models: dash.models,
        dateRange: "7d",
      }),
    );
    expect(chartHtml).toContain("Loading trend chart");
  });

  test("renders Recharts LineChart with inline model dot legend in UsageTrendChart", async () => {
    const { default: UsageTrendChart } = await import(
      "@/features/usage/UsageTrendChart"
    );
    const dash = makeDashboard();
    const chartHtml = await renderInLocale(
      "en-US",
      createElement(UsageTrendChart, {
        points: dash.dailySeries,
        models: dash.models,
        dateRange: "7d",
        anchorDate: new Date(Date.UTC(2026, 11, 7)),
      }),
    );
    expect(chartHtml).toContain('data-testid="usage-trend-chart-canvas"');
    expect(chartHtml).toContain('data-slot="chart"');
    expect(chartHtml).toContain('role="region"');
    expect(chartHtml).not.toContain('role="img"');
    expect(chartHtml).toContain('data-testid="usage-trend-data-table"');
    expect(chartHtml).toContain("recharts-responsive-container");
    expect(chartHtml).toContain("claude-sonnet-4-6");
    expect(chartHtml).toContain("codex-mini");
    expect(chartHtml).toContain("--color-model0: var(--chart-1)");
    expect(chartHtml).toContain("--color-model1: var(--chart-2)");
  });

  test("buildHeatmapGrid preserves anchorDate and exact day count across DST spring-forward windows", () => {
    for (const [year, monthIndex, day, expectedIso] of [
      [2026, 2, 8, "2026-03-08"],
      [2026, 2, 29, "2026-03-29"],
      [2026, 10, 1, "2026-11-01"],
    ] as const) {
      const anchor = new Date(year, monthIndex, day);
      const weeks = buildHeatmapGrid(
        [
          {
            date: expectedIso,
            totalTokens: 12_345,
            totalPricedCostNanodollars: 100_000,
            costConfidence: "known",
            turns: 3,
          },
        ],
        anchor,
      );
      const flat = weeks.flat();
      const startUtcMs = Date.UTC(year, monthIndex, day) - 364 * 86_400_000;
      const expectedTotalDays = 365 + new Date(startUtcMs).getUTCDay();
      expect(flat).toHaveLength(expectedTotalDays);
      expect(flat[flat.length - 1]?.date).toBe(expectedIso);
      expect(flat[flat.length - 1]?.totalTokens).toBe(12_345);
      expect(flat[flat.length - 1]?.level).toBe(4);
      const uniqueDates = new Set(flat.map((cell) => cell.date));
      expect(uniqueDates.size).toBe(expectedTotalDays);
    }
  });
});

describe("Settings navigation and sidebar search for Usage and Providers", () => {
  test("openUsageSettings navigates directly to Settings -> usage", () => {
    useNavigationStore.getState().openUsageSettings();
    const state = useNavigationStore.getState();
    expect(state.activeView).toBe("settings");
    expect(state.settingsSection).toBe("usage");
  });

  test("SettingsSidebar search routes usage terms to usage and quota/rate-limit terms to providers", async () => {
    await i18n.changeLanguage("zh-CN");
    const zhUsage = filterSettingsNavItems("用量", (key) => i18n.t(key));
    expect(zhUsage.some((item) => item.id === "usage")).toBe(true);
    const zhAltUsage = filterSettingsNavItems("使用统计", (key) => i18n.t(key));
    expect(zhAltUsage.some((item) => item.id === "usage")).toBe(true);
    const zhQuota = filterSettingsNavItems("配额", (key) => i18n.t(key));
    expect(zhQuota.some((item) => item.id === "providers")).toBe(true);
    expect(zhQuota.some((item) => item.id === "usage")).toBe(false);

    await i18n.changeLanguage("en-US");
    const enRateLimit = filterSettingsNavItems("rate limit", (key) =>
      i18n.t(key),
    );
    expect(enRateLimit.some((item) => item.id === "providers")).toBe(true);
    expect(enRateLimit.some((item) => item.id === "usage")).toBe(false);
  });

  test("falls back deleted workspace filters to all workspaces", () => {
    expect(
      resolveExistingWorkspaceId("ws-deleted", [
        { id: "ws-1" },
        { id: "ws-2" },
      ]),
    ).toBeNull();
    expect(
      resolveExistingWorkspaceId("ws-2", [{ id: "ws-1" }, { id: "ws-2" }]),
    ).toBe("ws-2");
  });
});

describe("UsageStatsSection non-blocking refresh orchestration", () => {
  test("shouldSyncModelPricingOnRefresh skips remote sync only when pricing is fresh, error-free, and all turns are priced", () => {
    const nowMs = 1_765_000_100_000;
    const ttlMs = PRICING_CATALOG_TTL_SECS * 1_000;
    const freshFullyPriced = makeDashboard({
      summary: {
        ...makeDashboard().summary,
        cost: makeCost({ unknownCostTurns: 0 }),
      },
      pricingStatus: {
        syncedAtMs: nowMs - 60_000,
        modelCount: 420,
        sourceUrl: "https://example.invalid/pricing.json",
        usingCachedFallback: false,
        cooldownUntilMs: null,
        lastError: null,
      },
    });

    expect(shouldSyncModelPricingOnRefresh(null, nowMs)).toBe(true);
    expect(shouldSyncModelPricingOnRefresh(freshFullyPriced, nowMs)).toBe(
      false,
    );
    expect(
      shouldSyncModelPricingOnRefresh(
        {
          ...freshFullyPriced,
          pricingStatus: {
            ...freshFullyPriced.pricingStatus,
            syncedAtMs: null,
          },
        },
        nowMs,
      ),
    ).toBe(true);
    expect(
      shouldSyncModelPricingOnRefresh(
        {
          ...freshFullyPriced,
          pricingStatus: {
            ...freshFullyPriced.pricingStatus,
            lastError: "timeout",
          },
        },
        nowMs,
      ),
    ).toBe(true);
    expect(
      shouldSyncModelPricingOnRefresh(
        {
          ...freshFullyPriced,
          summary: {
            ...freshFullyPriced.summary,
            cost: makeCost({ unknownCostTurns: 1 }),
          },
        },
        nowMs,
      ),
    ).toBe(true);
    expect(
      shouldSyncModelPricingOnRefresh(
        {
          ...freshFullyPriced,
          pricingStatus: {
            ...freshFullyPriced.pricingStatus,
            syncedAtMs: nowMs - ttlMs,
          },
        },
        nowMs,
      ),
    ).toBe(true);
  });

  test("refreshUsageDashboard resolves immediately without blocking on slow pricing sync, deduplicates clicks, and re-invalidates on fresh pricing", async () => {
    const queryClient = new QueryClient();
    const invalidatedKeys: unknown[] = [];
    const originalInvalidate = queryClient.invalidateQueries.bind(queryClient);
    queryClient.invalidateQueries = ((filters?: {
      queryKey?: readonly unknown[];
    }) => {
      invalidatedKeys.push(filters?.queryKey);
      return originalInvalidate(filters);
    }) as typeof queryClient.invalidateQueries;

    let resolvePricing!: (status: PricingSyncStatus) => void;
    let pricingCalls = 0;
    const syncPricing = () => {
      pricingCalls += 1;
      return new Promise<PricingSyncStatus>((resolve) => {
        resolvePricing = resolve;
      });
    };

    const snapshot = makeDashboard();
    const pricingSyncInFlight = { current: false };

    // Must resolve immediately even while syncPricing() is still pending.
    await refreshUsageDashboard({
      queryClient,
      snapshot,
      pricingSyncInFlight,
      syncPricing,
      nowMs: 1_765_000_100_000,
    });
    expect(pricingCalls).toBe(1);
    expect(pricingSyncInFlight.current).toBe(true);
    expect(invalidatedKeys).toEqual([usageQueryKey({ kind: "dashboard" })]);

    // A second rapid click refreshes local dashboard queries immediately without stacking a second pricing sync.
    await refreshUsageDashboard({
      queryClient,
      snapshot,
      pricingSyncInFlight,
      syncPricing,
      nowMs: 1_765_000_100_500,
    });
    expect(pricingCalls).toBe(1);
    expect(invalidatedKeys).toHaveLength(2);

    // Once background pricing completes with a newer syncedAtMs, dashboard queries re-invalidate automatically.
    resolvePricing({
      syncedAtMs: 1_765_000_101_000,
      modelCount: 425,
      sourceUrl: "https://example.invalid/pricing.json",
      usingCachedFallback: false,
      cooldownUntilMs: null,
      lastError: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pricingSyncInFlight.current).toBe(false);
    expect(invalidatedKeys).toHaveLength(3);
    expect(invalidatedKeys).not.toContainEqual(
      usageQueryKey({ kind: "runtime-status" }),
    );
  });

  test("refreshUsageDashboard skips remote pricing sync when fresh and priced, and ignores failed background syncs", async () => {
    const queryClient = new QueryClient();
    const invalidatedKeys: unknown[] = [];
    queryClient.invalidateQueries = (async (filters?: {
      queryKey?: unknown;
    }) => {
      invalidatedKeys.push(filters?.queryKey);
    }) as typeof queryClient.invalidateQueries;

    let pricingCalls = 0;
    const nowMs = 1_765_000_100_000;
    const freshSnapshot = makeDashboard({
      summary: {
        ...makeDashboard().summary,
        cost: makeCost({ unknownCostTurns: 0 }),
      },
      pricingStatus: {
        syncedAtMs: nowMs - 60_000,
        modelCount: 420,
        sourceUrl: "https://example.invalid/pricing.json",
        usingCachedFallback: false,
        cooldownUntilMs: null,
        lastError: null,
      },
    });
    const pricingSyncInFlight = { current: false };

    await refreshUsageDashboard({
      queryClient,
      snapshot: freshSnapshot,
      pricingSyncInFlight,
      syncPricing: async () => {
        pricingCalls += 1;
        return freshSnapshot.pricingStatus;
      },
      nowMs,
    });
    expect(pricingCalls).toBe(0);
    expect(invalidatedKeys).toEqual([usageQueryKey({ kind: "dashboard" })]);

    // When a background sync returns an error, it must not trigger a second dashboard invalidation.
    const unpricedSnapshot = makeDashboard();
    await refreshUsageDashboard({
      queryClient,
      snapshot: unpricedSnapshot,
      pricingSyncInFlight,
      syncPricing: async () => {
        pricingCalls += 1;
        return {
          ...unpricedSnapshot.pricingStatus,
          lastError: "Pricing catalog fetch timed out after 15s",
        };
      },
      nowMs,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pricingCalls).toBe(1);
    expect(pricingSyncInFlight.current).toBe(false);
    expect(invalidatedKeys).toHaveLength(2);
  });

  test("renders lightweight pricing sync error banner with Retry button only when pricingStatus.lastError is present", async () => {
    // Healthy state: zero pricing diagnostics rendered.
    const healthyHtml = await renderInLocale(
      "en-US",
      createElement(UsageDashboardBody, {
        snapshot: makeDashboard(),
        dateRange: "7d",
        onDateRangeChange: () => {},
        onRetryPricingSync: () => {},
      }),
    );
    expect(healthyHtml).not.toContain(
      'data-testid="usage-pricing-error-banner"',
    );
    expect(healthyHtml).not.toContain(
      'data-testid="usage-pricing-retry-button"',
    );

    // Failed without cached fallback (en-US & zh-CN).
    const uncachedErrorSnap = makeDashboard({
      pricingStatus: {
        syncedAtMs: null,
        modelCount: 0,
        sourceUrl: "https://models.dev/api.json",
        usingCachedFallback: false,
        cooldownUntilMs: 1_765_000_060_000,
        lastError: "Pricing catalog fetch timed out after 15s",
      },
    });
    const enErrorHtml = await renderInLocale(
      "en-US",
      createElement(UsageDashboardBody, {
        snapshot: uncachedErrorSnap,
        dateRange: "7d",
        onDateRangeChange: () => {},
        onRetryPricingSync: () => {},
      }),
    );
    expect(enErrorHtml).toContain('data-testid="usage-pricing-error-banner"');
    expect(enErrorHtml).toContain('data-testid="usage-pricing-retry-button"');
    expect(enErrorHtml).toContain("Pricing catalog fetch timed out after 15s");
    expect(enErrorHtml).toContain(">Retry<");

    const zhCachedErrorSnap = makeDashboard({
      pricingStatus: {
        ...uncachedErrorSnap.pricingStatus,
        syncedAtMs: 1_764_900_000_000,
        modelCount: 300,
        usingCachedFallback: true,
      },
    });
    const zhCachedHtml = await renderInLocale(
      "zh-CN",
      createElement(UsageDashboardBody, {
        snapshot: zhCachedErrorSnap,
        dateRange: "7d",
        onDateRangeChange: () => {},
        onRetryPricingSync: () => {},
      }),
    );
    expect(zhCachedHtml).toContain('data-testid="usage-pricing-error-banner"');
    expect(zhCachedHtml).toContain("缓存");
    expect(zhCachedHtml).toContain(">重试<");
  });

  test("retryModelPricingSync forces pricing catalog sync and invalidates dashboard queries once", async () => {
    const queryClient = new QueryClient();
    const invalidatedKeys: unknown[] = [];
    queryClient.invalidateQueries = (async (filters?: {
      queryKey?: unknown;
    }) => {
      invalidatedKeys.push(filters?.queryKey);
    }) as typeof queryClient.invalidateQueries;

    let syncCalls = 0;
    const pricingSyncInFlight = { current: false };
    await retryModelPricingSync({
      queryClient,
      pricingSyncInFlight,
      syncPricing: async () => {
        syncCalls += 1;
        return {
          syncedAtMs: 1_765_000_200_000,
          modelCount: 500,
          sourceUrl: "https://models.dev/api.json",
          usingCachedFallback: false,
          cooldownUntilMs: null,
          lastError: null,
        };
      },
    });
    expect(syncCalls).toBe(1);
    expect(pricingSyncInFlight.current).toBe(false);
    expect(invalidatedKeys).toEqual([usageQueryKey({ kind: "dashboard" })]);
  });
});
