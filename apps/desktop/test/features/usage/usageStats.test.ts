/**
 * Unit tests for Settings -> Usage Stats & Runtime Status UI (`features/usage`),
 * covering formatters, 3-state cost honesty, deleted-thread snapshots, 52-week heatmap,
 * Runtime Status failure cards, navigation wiring, and SettingsSidebar keyword search.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  RuntimeStatusSnapshot,
  UsageCostSummary,
  UsageDashboardSnapshot,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import {
  RuntimeStatusBody,
  shouldShowUsageTabLoading,
  UsageTrendChartSlot,
} from "@/features/usage";
import { AppUsageBody } from "@/features/usage/AppUsageBody";
import { buildHeatmapGrid } from "@/features/usage/heatmapModel";
import i18n from "@/i18n";
import {
  formatCompactTokens,
  formatCountdownMs,
  formatPercent,
  formatUsageUsd,
  resolveRemainingRateLimitMs,
} from "@/lib/usageFormat";
import { resolveExistingWorkspaceId, useNavigationStore } from "@/state";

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
    dateRange: "30d",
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
    ],
    threads: [
      {
        threadId: "thread-live-1",
        threadTitle: "Refactor usage telemetry",
        provider: "claude",
        instanceId: "claude",
        threadDeleted: false,
        tokens: {
          inputTokens: 80_000,
          outputTokens: 15_000,
          cacheReadTokens: 60_000,
          cacheWriteTokens: 5_000,
          reasoningTokens: 0,
          totalTokens: 160_000,
        },
        cost: makeCost({
          confidence: "known",
          knownCostNanodollars: 1_100_000_000,
          estimatedCostNanodollars: 0,
          totalPricedCostNanodollars: 1_100_000_000,
          cacheSavingsNanodollars: 200_000_000,
          knownCostTurns: 4,
          estimatedCostTurns: 0,
          unknownCostTurns: 0,
        }),
        turns: 4,
        lastCompletedAt: 1_765_000_000_000,
      },
      {
        threadId: null,
        threadTitle: "Removed legacy thread",
        provider: "claude",
        instanceId: "claude",
        threadDeleted: true,
        tokens: {
          inputTokens: 20_000,
          outputTokens: 5_000,
          cacheReadTokens: 20_000,
          cacheWriteTokens: 5_000,
          reasoningTokens: 0,
          totalTokens: 50_000,
        },
        cost: makeCost({
          confidence: "unknown",
          knownCostNanodollars: 0,
          estimatedCostNanodollars: 0,
          totalPricedCostNanodollars: null,
          cacheSavingsNanodollars: 0,
          knownCostTurns: 0,
          estimatedCostTurns: 0,
          unknownCostTurns: 1,
        }),
        turns: 1,
        lastCompletedAt: 1_764_900_000_000,
      },
    ],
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

function makeRuntimeStatus(): RuntimeStatusSnapshot {
  return {
    generatedAtMs: 1_765_000_000_000,
    instances: [
      {
        instanceId: "claude",
        provider: "claude",
        displayName: "Claude Code",
        enabled: true,
        available: true,
        unavailableKind: null,
        statusMessage: null,
        lastProbeAtMs: 1_765_000_000_000,
        latestModelId: "claude-sonnet-4-6",
        lastFailure: {
          category: "rate_limit",
          code: "rate_limit_exceeded",
          summary: "Rate limit exceeded on Claude API",
          errorId: "PM-RL-4029",
          retryable: true,
          occurredAtMs: 1_765_000_000_000,
          resetAtMs: 1_765_000_180_000,
          retryAfterMs: null,
          threadId: null,
        },
        quotaWindows: [],
      },
      {
        instanceId: "codex-work",
        provider: "codex",
        displayName: "Codex Work",
        enabled: true,
        available: false,
        unavailableKind: "other",
        statusMessage: "Authentication token expired",
        lastProbeAtMs: null,
        latestModelId: null,
        lastFailure: {
          category: "auth",
          code: "unauthorized",
          summary: "Invalid API key",
          errorId: "PM-AUTH-1001",
          retryable: false,
          occurredAtMs: 1_765_000_000_000,
          resetAtMs: null,
          retryAfterMs: null,
          threadId: null,
        },
        quotaWindows: [],
      },
    ],
    pricingStatus: {
      syncedAtMs: 1_765_000_000_000,
      modelCount: 420,
      sourceUrl: "https://example.invalid/pricing.json",
      usingCachedFallback: false,
      cooldownUntilMs: null,
      lastError: null,
    },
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

describe("usage formatters and 3-state cost honesty", () => {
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
  });

  test("computes rate-limit countdowns (including decrementing retryAfterMs) and 52-week heatmap buckets", () => {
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

    const grid = buildHeatmapGrid(
      [
        {
          date: "2026-12-07",
          totalTokens: 100_000,
          totalPricedCostNanodollars: 500_000_000,
          costConfidence: "estimated",
          turns: 4,
        },
        {
          date: "2026-12-06",
          totalTokens: 20_000,
          totalPricedCostNanodollars: 100_000_000,
          costConfidence: "known",
          turns: 1,
        },
      ],
      new Date(Date.UTC(2026, 11, 7)),
    );
    expect(grid.length).toBeGreaterThanOrEqual(52);
    const flat = grid.flat();
    expect(flat.find((c) => c.date === "2026-12-07")?.level).toBe(4);
    expect(flat.find((c) => c.date === "2026-12-06")?.level).toBe(2);
  });
});

describe("AppUsageBody and RuntimeStatusBody presentation", () => {
  test("renders 5-card strip, 3-state cost badges, cache savings, and deleted-thread snapshot", async () => {
    const html = await renderInLocale(
      "en-US",
      createElement(AppUsageBody, {
        snapshot: makeDashboard(),
        dateRange: "30d",
        onDateRangeChange: () => {},
        onOpenThread: () => {},
        onRequestReset: () => {},
        anchorDate: new Date(Date.UTC(2026, 11, 7)),
      }),
    );

    expect(html).toContain("245.0K");
    expect(html).toContain("$1.43");
    expect(html).toContain("Est. cache savings $0.31");
    expect(html).toContain("40%");
    expect(html).toContain("Refactor usage telemetry");
    expect(html).toContain("Removed legacy thread");
    expect(html).toContain('data-testid="usage-thread-deleted-badge"');
    expect(html).toContain('data-confidence="known"');
    expect(html).toContain('data-confidence="estimated"');
    expect(html).toContain('data-confidence="unknown"');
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
      createElement(AppUsageBody, {
        snapshot,
        dateRange: "7d",
        onDateRangeChange: () => {},
        onRequestReset: () => {},
      }),
    );

    expect(html).toContain(">Unknown<");
    expect(html).not.toContain(">$0.00<");
  });

  test("renders a single EmptyState when usage snapshot has zero activity", async () => {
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
      createElement(AppUsageBody, {
        snapshot: emptySnapshot,
        dateRange: "30d",
        onDateRangeChange: () => {},
        onRequestReset: () => {},
      }),
    );

    expect(html).toContain('data-testid="app-usage-empty-state"');
    expect(html).toContain("No usage recorded yet");
    expect(html).not.toContain('data-testid="usage-summary-strip"');
    expect(html).not.toContain('data-testid="usage-reset-trigger-button"');
  });

  test("renders RuntimeStatusBody with honest Rate Limited / Error / Not Probed badges (never mislabeling as Ready)", async () => {
    const status = makeRuntimeStatus();
    status.instances.push({
      instanceId: "pi-unprobed",
      provider: "pi",
      displayName: "Pi Unprobed",
      enabled: true,
      available: false,
      unavailableKind: null,
      statusMessage: null,
      lastProbeAtMs: null,
      latestModelId: null,
      lastFailure: null,
      quotaWindows: [
        {
          windowId: "five_hour",
          label: "5h",
          usedPercent: 82,
          resetAtMs: 1_765_000_000_000 + 3_600_000,
        },
      ],
    });
    const html = await renderInLocale(
      "en-US",
      createElement(RuntimeStatusBody, {
        snapshot: status,
        probingInstanceIds: new Set<string>(),
        onReprobe: () => {},
        onOpenMarketplace: () => {},
        nowMs: 1_765_000_000_000,
      }),
    );

    expect(html).toContain("Claude Code");
    expect(html).toContain("claude-sonnet-4-6");
    expect(html).toContain("Rate Limited");
    expect(html).toContain("Resets in ~3m");
    expect(html).toContain("PM-RL-4029");
    expect(html).toContain("Codex Work");
    expect(html).toContain(">Error<");
    expect(html).toContain("PM-AUTH-1001");
    expect(html).toContain("Pi Unprobed");
    expect(html).toContain("Not Probed");
    expect(html).not.toContain(">Ready<");
    expect(html).toContain("runtime-quota-windows");
    expect(html).toContain("82% used");
    expect(html).toContain("Re-probe");
    expect(html).toContain("Agent Marketplace");
  });

  test("renders empty fallback and lazy loading placeholder in UsageTrendChartSlot", async () => {
    const emptyHtml = await renderInLocale(
      "en-US",
      createElement(UsageTrendChartSlot, { points: [] }),
    );
    expect(emptyHtml).toContain(
      "No daily points available in the selected range.",
    );

    const chartHtml = await renderInLocale(
      "en-US",
      createElement(UsageTrendChartSlot, {
        points: makeDashboard().dailySeries,
      }),
    );
    expect(chartHtml).toContain("Loading trend chart");
  });

  test("renders shadcn ChartContainer with honest 5-bucket series and dynamic top caps in UsageTrendChart", async () => {
    const { default: UsageTrendChart, buildUsageTrendChartData } = await import(
      "@/features/usage/UsageTrendChart"
    );
    const data = buildUsageTrendChartData([
      ...makeDashboard().dailySeries,
      {
        date: "2026-12-08",
        tokens: {
          inputTokens: 50_000,
          outputTokens: 12_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 62_000,
        },
        cost: makeCost(),
        turns: 2,
      },
    ]);
    expect(data[0]?.input).toBe(120_000);
    expect(data[0]?.output).toBe(30_000);
    expect(data[0]?.cacheRead).toBe(80_000);
    expect(data[0]?.cacheWrite).toBe(10_000);
    expect(data[0]?.reasoning).toBe(5_000);
    expect(data[0]?.topSeriesKey).toBe("reasoning");
    expect(data[1]?.topSeriesKey).toBe("output");

    const chartHtml = await renderInLocale(
      "en-US",
      createElement(UsageTrendChart, {
        points: makeDashboard().dailySeries,
      }),
    );
    expect(chartHtml).toContain('data-testid="usage-trend-chart-canvas"');
    expect(chartHtml).toContain('data-slot="chart"');
    expect(chartHtml).toContain('role="img"');
    expect(chartHtml).toContain("recharts-responsive-container");
    expect(chartHtml).toContain("--color-input: var(--chart-1)");
    expect(chartHtml).toContain("--color-output: var(--chart-2)");
    expect(chartHtml).toContain("--color-cacheRead: var(--chart-3)");
    expect(chartHtml).toContain("--color-cacheWrite: var(--chart-4)");
    expect(chartHtml).toContain("--color-reasoning: var(--chart-5)");
    expect(chartHtml).not.toContain("bg-info");
    expect(chartHtml).not.toContain("var(--text-xs)");
  });

  test("buildHeatmapGrid preserves anchorDate and exact day count across DST spring-forward windows", () => {
    // 2026-03-08 (US) and 2026-03-29 (EU/Brazil midnight-DST class) spring-forward boundaries.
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
      // Verify strictly monotonic unique calendar dates with zero skipped or duplicated DST days.
      const uniqueDates = new Set(flat.map((cell) => cell.date));
      expect(uniqueDates.size).toBe(expectedTotalDays);
    }
  });
});

describe("Settings navigation and sidebar search for Usage Stats", () => {
  test("openUsageSettings navigates directly to Settings -> usage on requested tab", () => {
    useNavigationStore.getState().openUsageSettings("runtime-status");
    const state = useNavigationStore.getState();
    expect(state.activeView).toBe("settings");
    expect(state.settingsSection).toBe("usage");
    expect(state.usageSettingsTab).toBe("runtime-status");

    useNavigationStore.getState().openUsageSettings();
    expect(useNavigationStore.getState().usageSettingsTab).toBe("app-usage");
  });

  test("SettingsSidebar search matches usage and runtime keywords in both locales", async () => {
    await i18n.changeLanguage("zh-CN");
    const zhHits = filterSettingsNavItems("用量", (key) => i18n.t(key));
    expect(zhHits.some((item) => item.id === "usage")).toBe(true);

    await i18n.changeLanguage("en-US");
    const enHits = filterSettingsNavItems("rate limit", (key) => i18n.t(key));
    expect(enHits.some((item) => item.id === "usage")).toBe(true);
  });

  test("falls back deleted workspace filters to all workspaces, guards per-tab loading, and tracks concurrent reprobes", async () => {
    expect(
      resolveExistingWorkspaceId("ws-deleted", [
        { id: "ws-1" },
        { id: "ws-2" },
      ]),
    ).toBeNull();
    expect(
      resolveExistingWorkspaceId("ws-2", [{ id: "ws-1" }, { id: "ws-2" }]),
    ).toBe("ws-2");

    // Switching to unloaded Runtime Status while App Usage already has cached data still shows loading.
    expect(
      shouldShowUsageTabLoading({
        activeTab: "runtime-status",
        loading: true,
        hasDashboard: true,
        hasRuntimeStatus: false,
      }),
    ).toBe(true);
    expect(
      shouldShowUsageTabLoading({
        activeTab: "app-usage",
        loading: true,
        hasDashboard: true,
        hasRuntimeStatus: false,
      }),
    ).toBe(false);

    const status = makeRuntimeStatus();
    const html = await renderInLocale(
      "en-US",
      createElement(RuntimeStatusBody, {
        snapshot: status,
        probingInstanceIds: new Set(["claude", "codex-work"]),
        onReprobe: () => {},
        onOpenMarketplace: () => {},
        nowMs: 1_765_000_000_000,
      }),
    );
    expect(html.match(/Probing…/g)).toHaveLength(2);
    expect(html.match(/animate-spin/g)).toHaveLength(2);
  });
});
