/**
 * Behavior tests for Composer context-usage ring popover, bare compact button,
 * dynamic `/compact` capability gating, and `/compact [instructions]` slash parsing.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ContextUsage, SlashCommandInfo } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  ContextUsageButton,
  ContextUsagePopoverBody,
  deriveContextUsageRingModel,
  formatCompactTokenCount,
  parseCompactSlashCommand,
  resolveScopedThreadUsageSummary,
} from "@/features/threads/composer";
import { mergeSlashCommandCandidates } from "@/features/threads/composer-editor/slashCommandHelpers";
import i18n from "@/i18n";

const LOCAL_DESCRIPTIONS = {
  model: "Switch model",
  mode: "Switch permission mode",
  compact: "Compact thread context",
  compactArgumentHint: "[instructions]",
};

// Renders a React element wrapped in I18nextProvider for the requested locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));
}

afterEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("ContextUsageButton and ContextUsagePopoverBody", () => {
  test("formats compact token counts and derives semantic ring tones", () => {
    expect(formatCompactTokenCount(420)).toBe("420");
    expect(formatCompactTokenCount(48_200)).toBe("48.2k");
    expect(formatCompactTokenCount(200_000)).toBe("200k");
    expect(formatCompactTokenCount(1_250_000)).toBe("1.3M");

    expect(
      deriveContextUsageRingModel(
        { usedTokens: 50_000, maxTokens: 200_000 },
        false,
      ),
    ).toEqual({ ratio: 0.25, percent: 25, tone: "normal" });
    expect(
      deriveContextUsageRingModel(
        { usedTokens: 150_000, maxTokens: 200_000 },
        false,
      ),
    ).toEqual({ ratio: 0.75, percent: 75, tone: "warning" });
    expect(
      deriveContextUsageRingModel(
        { usedTokens: 180_000, maxTokens: 200_000 },
        false,
      ),
    ).toEqual({ ratio: 0.9, percent: 90, tone: "critical" });
    expect(
      deriveContextUsageRingModel(
        { usedTokens: 180_000, maxTokens: 200_000 },
        true,
      ),
    ).toEqual({ ratio: 0.9, percent: 90, tone: "pending" });
  });

  test("hides button completely when neither context usage nor compaction is supported", async () => {
    const html = await renderInLocale(
      "zh-CN",
      createElement(ContextUsageButton, {
        usage: null,
        pending: false,
        compactSupported: false,
        hasCompletedTurns: true,
        activeTurnRunning: false,
        compactionState: "idle",
        onCompact: () => {},
      }),
    );
    expect(html).toBe("");
  });

  test("renders minimal compact icon button when usage is unreported but compaction is supported", async () => {
    const idleEmptyHtml = await renderInLocale(
      "zh-CN",
      createElement(ContextUsageButton, {
        usage: null,
        pending: false,
        compactSupported: true,
        hasCompletedTurns: false,
        activeTurnRunning: false,
        compactionState: "idle",
        onCompact: () => {},
      }),
    );
    expect(idleEmptyHtml).toContain('data-testid="composer-compact-button"');
    expect(idleEmptyHtml).toContain("disabled");

    const readyHtml = await renderInLocale(
      "en-US",
      createElement(ContextUsageButton, {
        usage: null,
        pending: false,
        compactSupported: true,
        hasCompletedTurns: true,
        activeTurnRunning: false,
        compactionState: "idle",
        onCompact: () => {},
      }),
    );
    expect(readyHtml).toContain('data-testid="composer-compact-button"');
    expect(readyHtml).not.toContain("disabled=");
  });

  test("renders ring trigger with pending marker and popover body with used/max, pending badge, and compact CTA", async () => {
    const usage: ContextUsage = { usedTokens: 148_000, maxTokens: 200_000 };
    const triggerHtml = await renderInLocale(
      "zh-CN",
      createElement(ContextUsageButton, {
        usage,
        pending: true,
        compactSupported: true,
        hasCompletedTurns: true,
        activeTurnRunning: false,
        compactionState: "idle",
        onCompact: () => {},
      }),
    );
    expect(triggerHtml).toContain('data-testid="context-usage-trigger"');
    expect(triggerHtml).toContain('data-context-pending="true"');
    expect(triggerHtml).toContain('data-testid="context-usage-ring-svg"');

    const model = deriveContextUsageRingModel(usage, true);
    const popoverHtml = await renderInLocale(
      "en-US",
      createElement(ContextUsagePopoverBody, {
        usage,
        pending: true,
        model,
        compactSupported: true,
        hasCompletedTurns: true,
        activeTurnRunning: false,
        compactionState: "idle",
        onCompact: () => {},
      }),
    );
    expect(popoverHtml).toContain("148k / 200k tokens (74%)");
    expect(popoverHtml).toContain('data-testid="context-usage-pending-badge"');
    expect(popoverHtml).toContain(
      'data-testid="context-popover-compact-button"',
    );
    expect(popoverHtml).toContain("Compact context");

    const queuedPopoverHtml = await renderInLocale(
      "zh-CN",
      createElement(ContextUsagePopoverBody, {
        usage,
        pending: false,
        model: deriveContextUsageRingModel(usage, false),
        compactSupported: true,
        hasCompletedTurns: true,
        activeTurnRunning: true,
        compactionState: "idle",
        onCompact: () => {},
      }),
    );
    expect(queuedPopoverHtml).toContain("排队压缩上下文");

    const runningPopoverHtml = await renderInLocale(
      "zh-CN",
      createElement(ContextUsagePopoverBody, {
        usage,
        pending: false,
        model: deriveContextUsageRingModel(usage, false),
        compactSupported: true,
        hasCompletedTurns: true,
        activeTurnRunning: false,
        compactionState: "running",
        onCompact: () => {},
        onCancelCompaction: () => {},
      }),
    );
    expect(runningPopoverHtml).toContain(
      'data-testid="context-popover-cancel-button"',
    );
    expect(runningPopoverHtml).toContain("取消压缩");

    const unsupportedCompactHtml = await renderInLocale(
      "en-US",
      createElement(ContextUsagePopoverBody, {
        usage,
        pending: false,
        model: deriveContextUsageRingModel(usage, false),
        compactSupported: false,
        hasCompletedTurns: true,
        activeTurnRunning: false,
        compactionState: "idle",
        onCompact: () => {},
      }),
    );
    expect(unsupportedCompactHtml).not.toContain(
      'data-testid="context-popover-compact-button"',
    );
  });

  test("renders stats popover trigger when usage is unreported on a thread with completed turns and isolates cached thread usage", async () => {
    const statsTriggerHtml = await renderInLocale(
      "en-US",
      createElement(ContextUsageButton, {
        threadId: "thread-codex",
        usage: null,
        pending: false,
        compactSupported: false,
        hasCompletedTurns: true,
        activeTurnRunning: false,
        compactionState: "idle",
        onCompact: () => {},
        onOpenFullStats: () => {},
      }),
    );
    expect(statsTriggerHtml).toContain('data-testid="context-usage-trigger"');
    expect(statsTriggerHtml).not.toContain(
      'data-testid="composer-compact-button"',
    );

    const nullUsageBodyHtml = await renderInLocale(
      "en-US",
      createElement(ContextUsagePopoverBody, {
        usage: null,
        pending: false,
        model: null,
        compactSupported: false,
        hasCompletedTurns: true,
        activeTurnRunning: false,
        compactionState: "idle",
        onCompact: () => {},
        threadUsage: {
          threadId: "thread-codex",
          turns: 2,
          tokens: {
            inputTokens: 1_000,
            outputTokens: 500,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 1_500,
          },
          cacheHitRate: null,
          cost: {
            confidence: "unknown",
            knownCostNanodollars: 0,
            estimatedCostNanodollars: 0,
            totalPricedCostNanodollars: null,
            cacheSavingsNanodollars: 0,
            knownCostTurns: 0,
            estimatedCostTurns: 0,
            unknownCostTurns: 2,
          },
          latestModelId: null,
          lastCompletedAt: 1_765_000_000_000,
        },
        onOpenFullStats: () => {},
      }),
    );
    expect(nullUsageBodyHtml).toContain(
      'data-testid="popover-thread-usage-section"',
    );
    expect(nullUsageBodyHtml).not.toContain(
      'data-testid="context-usage-summary"',
    );
    expect(nullUsageBodyHtml).toContain(
      'data-testid="popover-view-full-stats"',
    );

    const cachedState = {
      threadId: "thread-a",
      summary: {
        threadId: "thread-a",
        turns: 1,
        tokens: {
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 150,
        },
        cacheHitRate: null,
        cost: {
          confidence: "unknown" as const,
          knownCostNanodollars: 0,
          estimatedCostNanodollars: 0,
          totalPricedCostNanodollars: null,
          cacheSavingsNanodollars: 0,
          knownCostTurns: 0,
          estimatedCostTurns: 0,
          unknownCostTurns: 1,
        },
        latestModelId: null,
        lastCompletedAt: 1_000,
      },
    };
    expect(
      resolveScopedThreadUsageSummary(cachedState, "thread-a")?.turns,
    ).toBe(1);
    expect(resolveScopedThreadUsageSummary(cachedState, "thread-b")).toBeNull();
  });
});

describe("dynamic /compact slash command gating and parsing", () => {
  test("hides /compact when capability is disabled even if provider catalog advertises it", () => {
    const providerCommands: SlashCommandInfo[] = [
      {
        name: "compact",
        description: "Provider compact",
        argumentHint: "[focus]",
        source: "native",
      },
      {
        name: "review",
        description: "Review code",
        argumentHint: null,
        source: "native",
      },
    ];

    const gatedOut = mergeSlashCommandCandidates(
      providerCommands,
      LOCAL_DESCRIPTIONS,
      {
        allowCompact: true,
        compactSupported: false,
        compactCustomInstructions: false,
      },
    );
    expect(gatedOut.map((cmd) => cmd.name)).not.toContain("compact");
    expect(gatedOut.map((cmd) => cmd.name)).toContain("review");
  });

  test("synthesizes /compact when capability is enabled and gates argumentHint on compactCustomInstructions", () => {
    const withoutInstructions = mergeSlashCommandCandidates(
      [],
      LOCAL_DESCRIPTIONS,
      {
        allowCompact: true,
        compactSupported: true,
        compactCustomInstructions: false,
      },
    );
    const compactNoHint = withoutInstructions.find(
      (cmd) => cmd.name === "compact",
    );
    expect(compactNoHint).toBeDefined();
    expect(compactNoHint?.argumentHint).toBeNull();

    const withInstructions = mergeSlashCommandCandidates(
      [],
      LOCAL_DESCRIPTIONS,
      {
        allowCompact: true,
        compactSupported: true,
        compactCustomInstructions: true,
      },
    );
    const compactWithHint = withInstructions.find(
      (cmd) => cmd.name === "compact",
    );
    expect(compactWithHint).toBeDefined();
    expect(compactWithHint?.argumentHint).toBe("[instructions]");
  });

  test("parses /compact with optional custom instructions and ignores unrelated commands", () => {
    expect(parseCompactSlashCommand("/compact")).toEqual({
      customInstructions: null,
    });
    expect(parseCompactSlashCommand("  /COMPACT   ")).toEqual({
      customInstructions: null,
    });
    expect(
      parseCompactSlashCommand("/compact keep API schema decisions"),
    ).toEqual({
      customInstructions: "keep API schema decisions",
    });
    expect(parseCompactSlashCommand("/compaction foo")).toBeNull();
    expect(parseCompactSlashCommand("please run /compact")).toBeNull();
  });
});
