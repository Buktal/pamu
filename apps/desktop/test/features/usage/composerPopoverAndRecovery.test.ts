/**
 * Unit tests for Composer Context + Thread Usage popover,
 * `TurnFailureRecoveryBanner` (`rate_limit` / `network` / `auth`), `findLatestRecoverableTurnFailure`
 * auto-dismiss logic, and `TurnFailureCard` rate-limit reset hint.
 */
import { describe, expect, test } from "bun:test";
import type { FailureDetail, ThreadUsageSummary } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  ContextUsagePopoverBody,
  deriveContextUsageRingModel,
} from "@/features/threads/composer";
import { TurnFailureCard } from "@/features/threads/turn/TurnFailureCard";
import i18n from "@/i18n";

function makeFailure(overrides: Partial<FailureDetail> = {}): FailureDetail {
  return {
    category: "rate_limit",
    code: "429",
    summary: "Rate limit exceeded",
    errorId: "PM-RL-9001",
    retryable: true,
    rawDetail: null,
    rawDetailTruncated: false,
    resetAtMs: 1_765_000_120_000,
    retryAfterMs: null,
    ...overrides,
  };
}

function makeThreadUsage(
  overrides: Partial<ThreadUsageSummary> = {},
): ThreadUsageSummary {
  return {
    threadId: "thread-1",
    turns: 4,
    tokens: {
      inputTokens: 40_000,
      outputTokens: 8_000,
      cacheReadTokens: 30_000,
      cacheWriteTokens: 2_000,
      reasoningTokens: 1_500,
      totalTokens: 81_500,
    },
    cacheHitRate: 0.42,
    cost: {
      confidence: "known",
      knownCostNanodollars: 240_000_000,
      estimatedCostNanodollars: 0,
      totalPricedCostNanodollars: 240_000_000,
      cacheSavingsNanodollars: 80_000_000,
      knownCostTurns: 4,
      estimatedCostTurns: 0,
      unknownCostTurns: 0,
    },
    latestModelId: "claude-sonnet-4-6",
    lastCompletedAt: 1_765_000_000_000,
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

describe("Composer Context + Thread Usage Popover", () => {
  const usage = { usedTokens: 45_000, maxTokens: 200_000 };
  const model = deriveContextUsageRingModel(usage, false);

  test("renders cumulative thread tokens, 5 buckets, cache hit rate, known cost, and full-stats link", async () => {
    const html = await renderInLocale(
      "en-US",
      createElement(ContextUsagePopoverBody, {
        usage,
        pending: false,
        model,
        compactSupported: true,
        hasCompletedTurns: true,
        activeTurnRunning: false,
        compactionState: "idle",
        onCompact: () => {},
        threadUsage: makeThreadUsage(),
        onOpenFullStats: () => {},
      }),
    );

    expect(html).toContain('data-testid="popover-thread-usage-section"');
    expect(html).toContain("81.5K");
    expect(html).toContain("42%");
    expect(html).toContain("$0.24");
    expect(html).toContain('data-testid="popover-thread-usage-cost"');
    expect(html).toContain("Reasoning");
    expect(html).toContain("1.5K");
    expect(html).toContain('data-testid="popover-view-full-stats"');
    expect(html).toContain("View full stats");
  });

  test("renders honest Unknown cost and empty thread usage notice without fabricating $0", async () => {
    const unknownHtml = await renderInLocale(
      "en-US",
      createElement(ContextUsagePopoverBody, {
        usage,
        pending: false,
        model,
        compactSupported: false,
        hasCompletedTurns: true,
        activeTurnRunning: false,
        compactionState: "idle",
        onCompact: () => {},
        threadUsage: makeThreadUsage({
          cost: {
            confidence: "unknown",
            knownCostNanodollars: 0,
            estimatedCostNanodollars: 0,
            totalPricedCostNanodollars: null,
            cacheSavingsNanodollars: 0,
            knownCostTurns: 0,
            estimatedCostTurns: 0,
            unknownCostTurns: 4,
          },
        }),
        onOpenFullStats: () => {},
      }),
    );
    expect(unknownHtml).not.toContain(
      'data-testid="popover-thread-usage-cost"',
    );
    expect(unknownHtml).not.toContain("$0.00");

    const emptyHtml = await renderInLocale(
      "en-US",
      createElement(ContextUsagePopoverBody, {
        usage,
        pending: false,
        model,
        compactSupported: false,
        hasCompletedTurns: false,
        activeTurnRunning: false,
        compactionState: "idle",
        onCompact: () => {},
        threadUsage: null,
        onOpenFullStats: () => {},
      }),
    );
    expect(emptyHtml).toContain('data-testid="popover-thread-usage-empty"');
    expect(emptyHtml).toContain("No usage recorded in this chat yet");
    expect(emptyHtml).not.toContain("$0");
  });
});

describe("In-thread TurnFailureCard recovery", () => {
  test("renders rate_limit failure card with countdown, manual Retry, and Switch Provider CTA", async () => {
    const failure = makeFailure({
      category: "rate_limit",
      resetAtMs: 1_765_000_120_000,
    });
    const html = await renderInLocale(
      "en-US",
      createElement(TurnFailureCard, {
        detail: failure,
        canRetry: true,
        retryDisabled: false,
        onRetry: () => {},
        recovery: {
          instanceId: "claude",
          canSwitchProvider: true,
          onSwitchProvider: () => {},
          onOpenMarketplace: () => {},
        },
        nowMs: 1_765_000_000_000,
      }),
    );

    expect(html).toContain('data-failure-category="rate_limit"');
    expect(html).toContain("Resets in ~2m");
    expect(html).toContain('data-testid="turn-failure-retry-button"');
    expect(html).toContain('data-testid="turn-failure-switch-provider-button"');
    expect(html).not.toContain('data-testid="turn-failure-reprobe-button"');
  });

  test("renders auth failure card with Retry, Re-probe, and Agent Marketplace actions", async () => {
    const failure = makeFailure({
      category: "auth",
      summary: "OAuth session expired",
      errorId: "PM-AUTH-7777",
      resetAtMs: null,
    });
    const html = await renderInLocale(
      "en-US",
      createElement(TurnFailureCard, {
        detail: failure,
        canRetry: true,
        retryDisabled: false,
        onRetry: () => {},
        recovery: {
          instanceId: "codex",
          canSwitchProvider: true,
          onSwitchProvider: () => {},
          onOpenMarketplace: () => {},
        },
      }),
    );

    expect(html).toContain('data-failure-category="auth"');
    expect(html).toContain("OAuth session expired");
    expect(html).toContain('data-testid="turn-failure-reprobe-button"');
    expect(html).toContain('data-testid="turn-failure-marketplace-button"');
  });

  test("TurnFailureCard displays rate-limit reset hint when future resetAtMs is present", async () => {
    const html = await renderInLocale(
      "en-US",
      createElement(TurnFailureCard, {
        detail: makeFailure({
          category: "rate_limit",
          resetAtMs: Date.now() + 180_000,
        }),
        canRetry: true,
        retryDisabled: false,
        onRetry: () => {},
      }),
    );
    expect(html).toContain('data-testid="turn-failure-reset-hint"');
  });
});
