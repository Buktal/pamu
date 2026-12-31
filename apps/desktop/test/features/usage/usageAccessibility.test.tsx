/**
 * Accessibility tests for Usage dashboard visualizations (`ChartContainer`,
 * `UsageTrendChart`, `UsageDistributionChart`, and `ActivityHeatmap`) covering
 * region landmarks, the visually hidden daily trend table, and the Base UI
 * hoverable/Escape-dismissible heatmap tooltip.
 */
import { describe, expect, test } from "bun:test";
import type {
  UsageDailyPoint,
  UsageHeatmapDay,
  UsageModelBreakdown,
  UsageProviderBreakdown,
} from "@pamu/contracts";
import {
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { decodeHtml } from "#test/support/html";
import {
  AppTooltipContent,
  Tooltip,
  TooltipProvider,
} from "@/components/Overlays";
import { ChartContainer } from "@/components/ui/chart";
import { ActivityHeatmap } from "@/features/usage/ActivityHeatmap";
import { UsageDashboardBody } from "@/features/usage/UsageDashboardBody";
import UsageDistributionChart from "@/features/usage/UsageDistributionChart";
import UsageTrendChart from "@/features/usage/UsageTrendChart";
import i18n from "@/i18n";

async function renderInLocale(
  locale: "en-US" | "zh-CN",
  element: ReactElement,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return decodeHtml(
    renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>{element}</I18nextProvider>,
    ),
  );
}

// Expands a function component inside `I18nextProvider` and collects all elements matching `predicate`.
function collectRenderedElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  results: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (!node) return results;
  if (Array.isArray(node)) {
    for (const child of node) {
      collectRenderedElements(child, predicate, results);
    }
    return results;
  }
  if (!isValidElement(node)) return results;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) results.push(el);
  if (typeof el.type === "function") {
    const fn = el.type as (props: Record<string, unknown>) => ReactNode;
    let expanded: ReactNode = null;
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(() => {
          expanded = fn(el.props);
          return null;
        }),
      ),
    );
    collectRenderedElements(expanded, predicate, results);
    return results;
  }
  const children = el.props.children as ReactNode | undefined;
  if (children !== undefined) {
    collectRenderedElements(children, predicate, results);
  }
  return results;
}

const CLAUDE_MODEL: UsageModelBreakdown = {
  provider: "claude",
  modelId: "claude-sonnet-4-6",
  turns: 4,
  tokenShare: 0.857,
  cacheHitRate: 0.2,
  tokens: {
    inputTokens: 100_000,
    outputTokens: 60_000,
    cacheReadTokens: 40_000,
    cacheWriteTokens: 10_000,
    reasoningTokens: 0,
    totalTokens: 210_000,
  },
  cost: {
    confidence: "known",
    knownCostNanodollars: 1_200_000_000,
    estimatedCostNanodollars: 0,
    totalPricedCostNanodollars: 1_200_000_000,
    knownCostTurns: 4,
    estimatedCostTurns: 0,
    unknownCostTurns: 0,
    cacheSavingsNanodollars: 0,
  },
};

const CODEX_MODEL: UsageModelBreakdown = {
  provider: "codex",
  modelId: "codex-mini",
  turns: 2,
  tokenShare: 0.143,
  cacheHitRate: 0,
  tokens: {
    inputTokens: 20_000,
    outputTokens: 15_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 35_000,
  },
  cost: {
    confidence: "estimated",
    knownCostNanodollars: 0,
    estimatedCostNanodollars: 230_000_000,
    totalPricedCostNanodollars: 230_000_000,
    knownCostTurns: 0,
    estimatedCostTurns: 2,
    unknownCostTurns: 0,
    cacheSavingsNanodollars: 0,
  },
};

const SAMPLE_MODELS: UsageModelBreakdown[] = [CLAUDE_MODEL, CODEX_MODEL];

const SAMPLE_PROVIDERS: UsageProviderBreakdown[] = [
  {
    provider: "claude",
    instanceId: null,
    turns: 4,
    cacheHitRate: 0.2,
    tokens: CLAUDE_MODEL.tokens,
    cost: CLAUDE_MODEL.cost,
  },
  {
    provider: "codex",
    instanceId: null,
    turns: 2,
    cacheHitRate: 0,
    tokens: CODEX_MODEL.tokens,
    cost: CODEX_MODEL.cost,
  },
];

const SAMPLE_POINTS: UsageDailyPoint[] = [
  {
    date: "2026-12-06",
    turns: 2,
    tokens: {
      inputTokens: 50_000,
      outputTokens: 25_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 75_000,
    },
    cost: {
      confidence: "known",
      knownCostNanodollars: 500_000_000,
      estimatedCostNanodollars: 0,
      totalPricedCostNanodollars: 500_000_000,
      knownCostTurns: 2,
      estimatedCostTurns: 0,
      unknownCostTurns: 0,
      cacheSavingsNanodollars: 0,
    },
    models: [{ modelId: "claude-sonnet-4-6", totalTokens: 75_000 }],
  },
  {
    date: "2026-12-07",
    turns: 4,
    tokens: {
      inputTokens: 120_000,
      outputTokens: 75_000,
      cacheReadTokens: 40_000,
      cacheWriteTokens: 10_000,
      reasoningTokens: 0,
      totalTokens: 245_000,
    },
    cost: {
      confidence: "estimated",
      knownCostNanodollars: 1_200_000_000,
      estimatedCostNanodollars: 230_000_000,
      totalPricedCostNanodollars: 1_430_000_000,
      knownCostTurns: 2,
      estimatedCostTurns: 2,
      unknownCostTurns: 0,
      cacheSavingsNanodollars: 0,
    },
    models: [
      { modelId: "claude-sonnet-4-6", totalTokens: 210_000 },
      { modelId: "codex-mini", totalTokens: 35_000 },
    ],
  },
];

const SAMPLE_HEATMAP_DAYS: UsageHeatmapDay[] = [
  {
    date: "2026-12-06",
    totalTokens: 100_000,
    totalPricedCostNanodollars: 1_500_000_000,
    costConfidence: "estimated",
    turns: 2,
  },
  {
    date: "2026-12-07",
    totalTokens: 50_000,
    totalPricedCostNanodollars: 500_000_000,
    costConfidence: "known",
    turns: 1,
  },
];

describe("Usage charts and heatmap accessibility", () => {
  test("ChartContainer defaults to role=region only when an accessible name is provided", () => {
    const namedByLabel = renderToStaticMarkup(
      <ChartContainer config={{}} aria-label="Token trend">
        <div />
      </ChartContainer>,
    );
    expect(namedByLabel).toContain('role="region"');
    expect(namedByLabel).toContain('aria-label="Token trend"');

    const namedByRef = renderToStaticMarkup(
      <ChartContainer config={{}} aria-labelledby="trend-heading">
        <div />
      </ChartContainer>,
    );
    expect(namedByRef).toContain('role="region"');

    const unnamed = renderToStaticMarkup(
      <ChartContainer config={{}}>
        <div />
      </ChartContainer>,
    );
    expect(unnamed).not.toContain('role="region"');
    expect(unnamed).not.toContain('role="img"');
  });

  test("UsageTrendChart exposes role=region and renders sr-only data table matching active date range", async () => {
    const html7d = await renderInLocale(
      "en-US",
      <UsageTrendChart
        points={SAMPLE_POINTS}
        models={SAMPLE_MODELS}
        dateRange="7d"
        anchorDate={new Date(Date.UTC(2026, 11, 7))}
      />,
    );

    expect(html7d).toContain('role="region"');
    expect(html7d).toContain('aria-label="Daily token trend"');
    expect(html7d).not.toContain('role="img"');

    expect(html7d).toContain(
      '<table class="sr-only" data-testid="usage-trend-data-table">',
    );
    expect(html7d).toContain("<caption>Daily token trend</caption>");
    expect(html7d).toContain('<th scope="col">Date</th>');
    expect(html7d).toContain('<th scope="col">Total tokens</th>');
    expect(html7d).toContain('<th scope="col">Cost</th>');
    expect(html7d).toContain('<th scope="col">claude-sonnet-4-6</th>');
    expect(html7d).toContain('<th scope="col">codex-mini</th>');

    const tbodyMatch7d = html7d.match(/<tbody>([\s\S]*?)<\/tbody>/);
    expect(tbodyMatch7d).not.toBeNull();
    const rowCount7d = tbodyMatch7d?.[1]?.match(/<tr>/g)?.length ?? 0;
    expect(rowCount7d).toBe(7);

    expect(html7d).toContain(
      '<th scope="row">2026-12-06</th><td>75.0K tokens</td><td>$0.50</td><td>75.0K tokens</td><td>0 tokens</td>',
    );
    expect(html7d).toContain(
      '<th scope="row">2026-12-07</th><td>245.0K tokens</td><td>~$1.43</td><td>210.0K tokens</td><td>35.0K tokens</td>',
    );

    const html30d = await renderInLocale(
      "zh-CN",
      <UsageTrendChart
        points={SAMPLE_POINTS}
        models={SAMPLE_MODELS}
        dateRange="30d"
        anchorDate={new Date(Date.UTC(2026, 11, 7))}
      />,
    );
    expect(html30d).toContain('<th scope="col">日期</th>');
    expect(html30d).toContain('<th scope="col">总 Token</th>');
    expect(html30d).toContain('<th scope="col">费用</th>');
    const tbodyMatch30d = html30d.match(/<tbody>([\s\S]*?)<\/tbody>/);
    expect(tbodyMatch30d?.[1]?.match(/<tr>/g)?.length).toBe(30);
  });

  test("UsageDistributionChart uses role=region instead of role=img for model and provider views", async () => {
    const modelHtml = await renderInLocale(
      "en-US",
      <UsageDistributionChart
        models={SAMPLE_MODELS}
        providers={SAMPLE_PROVIDERS}
        dimension="model"
      />,
    );
    expect(modelHtml).toContain('role="region"');
    expect(modelHtml).toContain('aria-label="Model usage"');
    expect(modelHtml).not.toContain('role="img"');
    expect(modelHtml).toContain("claude-sonnet-4-6");

    const providerHtml = await renderInLocale(
      "en-US",
      <UsageDistributionChart
        models={SAMPLE_MODELS}
        providers={SAMPLE_PROVIDERS}
        dimension="provider"
      />,
    );
    expect(providerHtml).toContain('role="region"');
    expect(providerHtml).toContain('aria-label="Agent distribution"');
    expect(providerHtml).not.toContain('role="img"');
  });

  test("ActivityHeatmap mounts a single controlled Base UI tooltip without pointer-events-none and wires hover and Escape handlers", async () => {
    await i18n.changeLanguage("en-US");
    const tree = (
      <ActivityHeatmap
        days={SAMPLE_HEATMAP_DAYS}
        anchorDate={new Date(Date.UTC(2026, 11, 7))}
      />
    );

    const providers = collectRenderedElements(
      tree,
      (el) => el.type === TooltipProvider,
    );
    const tooltips = collectRenderedElements(tree, (el) => el.type === Tooltip);
    const contents = collectRenderedElements(
      tree,
      (el) => el.type === AppTooltipContent,
    );

    expect(providers).toHaveLength(1);
    expect(tooltips).toHaveLength(1);
    expect(contents).toHaveLength(1);

    const tooltipContent = contents[0];
    expect(tooltipContent).toBeDefined();
    expect(tooltipContent?.props.role).toBe("tooltip");
    expect(tooltipContent?.props["data-testid"]).toBe("usage-heatmap-tooltip");
    expect(String(tooltipContent?.props.className ?? "")).not.toContain(
      "pointer-events-none",
    );
    expect(typeof tooltipContent?.props.onMouseEnter).toBe("function");
    expect(typeof tooltipContent?.props.onMouseLeave).toBe("function");
    expect(tooltipContent?.props.collisionPadding).toBe(8);

    const gridTables = collectRenderedElements(
      tree,
      (el) => el.type === "table" && el.props.role === "grid",
    );
    expect(gridTables).toHaveLength(1);
    expect(typeof gridTables[0]?.props.onMouseLeave).toBe("function");

    const interactiveCells = collectRenderedElements(
      tree,
      (el) => el.type === "td" && typeof el.props.onKeyDown === "function",
    );
    expect(interactiveCells.length).toBeGreaterThan(300);
    const sampleCell = interactiveCells[interactiveCells.length - 1];
    expect(sampleCell).toBeDefined();
    expect(typeof sampleCell?.props.onFocus).toBe("function");
    expect(typeof sampleCell?.props.onBlur).toBe("function");
    expect(typeof sampleCell?.props.onMouseEnter).toBe("function");
    const tooltipClass = String(tooltipContent?.props.className ?? "");
    expect(tooltipClass).not.toContain("max-w-none");
    expect(tooltipClass).not.toContain("whitespace-nowrap");
    expect(tooltipClass).toContain("max-w-[calc(100vw-1rem)]");
  });

  test("UsageDashboardBody summary strip uses focusable tooltip triggers instead of native title attributes", async () => {
    const html = await renderInLocale(
      "en-US",
      <UsageDashboardBody
        snapshot={{
          dateRange: "7d",
          workspaceId: null,
          summary: {
            tokens: CLAUDE_MODEL.tokens,
            cost: CLAUDE_MODEL.cost,
            totalTurns: 4,
            activeDays: 1,
            activeProviders: 1,
            activeModels: 1,
            cacheHitRate: 0.2,
            durationMsSum: 1_200,
          },
          dailySeries: SAMPLE_POINTS,
          heatmapDays: SAMPLE_HEATMAP_DAYS,
          providers: SAMPLE_PROVIDERS,
          models: SAMPLE_MODELS,
          threads: [],
          pricingStatus: {
            syncedAtMs: 1_765_000_000_000,
            modelCount: 10,
            sourceUrl: "https://models.dev/api.json",
            usingCachedFallback: false,
            cooldownUntilMs: null,
            lastError: null,
          },
          rawRecordCount: 4,
          rollupRowCount: 1,
        }}
        dateRange="7d"
        refreshing={true}
        onRefresh={() => {}}
        onDateRangeChange={() => {}}
      />,
    );
    const strip = html.match(
      /<section[^>]*data-testid="usage-summary-strip"[\s\S]*?<\/section>/,
    )?.[0];
    expect(strip).toBeDefined();
    expect(strip).not.toContain('title="');
    expect(strip).toContain('data-slot="tooltip-trigger"');
    expect(html).toContain("motion-reduce:animate-none");
  });
});
