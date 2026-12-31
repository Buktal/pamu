/**
 * Unit tests for Composer Context + Thread Usage popover,
 * `TurnFailureRecoveryBanner` (`rate_limit` / `network` / `auth`), `findLatestRecoverableTurnFailure`
 * auto-dismiss logic, and `TurnFailureCard` rate-limit reset hint.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { FailureDetail, ThreadUsageSummary } from "@pamu/contracts";
import {
  Children,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  ContextUsagePopoverBody,
  deriveContextUsageRingModel,
} from "@/features/threads/composer";
import { TurnFailureCard } from "@/features/threads/failure";
import i18n from "@/i18n";
import { useDialogStore } from "@/state";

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

type AnyElement = ReactElement<Record<string, unknown>>;

// Module-level SSR probe component executing a render callback under React's hook dispatcher.
function RenderProbe({ run }: { run: () => void }) {
  run();
  return null;
}

// Renders a component tree once inside React's SSR hook dispatcher to capture its returned ReactNode.
function captureElement(element: ReactElement): ReactNode {
  let captured: ReactNode = null;
  const Component = element.type as (props: unknown) => ReactNode;
  renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(RenderProbe, {
        run: () => {
          captured = Component(element.props);
        },
      }),
    ),
  );
  return captured;
}

// Recursively locates a React element by data-testid, expanding local function components inside React's dispatcher.
function findByTestId(node: ReactNode, testId: string): AnyElement | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByTestId(child, testId);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as AnyElement;
  if (el.props["data-testid"] === testId) return el;
  if (el.props.children !== undefined) {
    for (const child of Children.toArray(el.props.children as ReactNode)) {
      const found = findByTestId(child, testId);
      if (found) return found;
    }
  }
  if (typeof el.type === "function") {
    const name = el.type.name;
    if (
      name === "TurnFailureActions" ||
      name === "TurnFailureDetailModal" ||
      name === "FailureDiagnosticsMenu"
    ) {
      return findByTestId(captureElement(el), testId);
    }
  }
  return null;
}

afterEach(() => {
  useDialogStore.setState({ diagnosticBundleOpen: false });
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
          onOpenProviderSettings: () => {},
        },
        nowMs: 1_765_000_000_000,
      }),
    );

    expect(html).toContain('data-failure-category="rate_limit"');
    expect(html).toContain("Resets in ~2m");
    expect(html).toContain('data-testid="turn-failure-retry-button"');
    expect(html).toContain('data-testid="turn-failure-switch-provider-button"');
    expect(html).toContain('data-testid="turn-failure-more-actions-button"');
    expect(html).not.toContain('data-testid="turn-failure-reprobe-button"');
    expect(html).not.toContain(
      'data-testid="turn-failure-provider-settings-button"',
    );
  });

  test("renders provider recovery with Provider settings label for auth, network, process, and provider categories", async () => {
    for (const category of [
      "auth",
      "network",
      "process",
      "provider",
    ] as const) {
      const failure = makeFailure({
        category,
        summary: `${category} failure summary`,
        errorId: `PM-${category.toUpperCase()}-7777`,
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
            onOpenProviderSettings: () => {},
          },
        }),
      );

      expect(html).toContain(`data-failure-category="${category}"`);
      expect(html).toContain('data-testid="turn-failure-reprobe-button"');
      expect(html).toContain(
        'data-testid="turn-failure-provider-settings-button"',
      );
      expect(html).toContain("Provider settings");
      expect(html).not.toContain("Agent Marketplace");
      expect(html).toContain('data-testid="turn-failure-more-actions-button"');
    }
  });

  test("clicking inline or modal Export diagnostic bundle opens the diagnostic bundle dialog", () => {
    const failure = makeFailure({
      category: "process",
      summary: "Agent process exited unexpectedly",
      rawDetail: "exit code 1",
    });
    const tree = captureElement(
      createElement(TurnFailureCard, {
        detail: failure,
        canRetry: true,
        retryDisabled: false,
        onRetry: () => {},
      }),
    );

    const inlineExport = findByTestId(
      tree,
      "turn-failure-export-diagnostics-button",
    );
    expect(inlineExport).not.toBeNull();
    if (!inlineExport) return;
    expect(useDialogStore.getState().diagnosticBundleOpen).toBe(false);
    (inlineExport.props.onClick as () => void)();
    expect(useDialogStore.getState().diagnosticBundleOpen).toBe(true);

    useDialogStore.setState({ diagnosticBundleOpen: false });
    const modalExport = findByTestId(
      tree,
      "turn-failure-modal-export-diagnostics-button",
    );
    expect(modalExport).not.toBeNull();
    if (!modalExport) return;
    (modalExport.props.onClick as () => void)();
    expect(useDialogStore.getState().diagnosticBundleOpen).toBe(true);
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
