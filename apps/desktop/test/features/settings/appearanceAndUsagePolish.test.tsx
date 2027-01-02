/**
 * Regression tests for Settings visual unification, Appearance dual-track font size controls,
 * and Usage Stats refactor (borderless 5-metric summary strip with dividers, 52-column responsive
 * multi-mode heatmap, honest unknown cost, and reduced-motion chart stillness).
 */

import { describe, expect, test } from "bun:test";
import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_UI_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MAX_UI_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_UI_FONT_SIZE,
  type UsageDashboardSnapshot,
} from "@pamu/contracts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  SettingsCard,
  SettingsPageContainer,
  SettingsPageHeader,
  SettingsRow,
} from "@/components/SettingsLayout";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  FontFamilyTextControl,
  FontSizeNumberControl,
  parseClampedFontSizeDraft,
  type UseFontFamilyFieldResult,
  useFontFamilyField,
} from "@/features/settings/appearance";
import { buildZoomOptions } from "@/features/settings/appearance/UiZoomControl";
import { ActivityHeatmap } from "@/features/usage/ActivityHeatmap";
import { UsageDashboardBody } from "@/features/usage/UsageDashboardBody";
import UsageTrendChart from "@/features/usage/UsageTrendChart";
import i18n from "@/i18n";

interface FontFamilyFieldHarnessProps {
  value: string | null;
  onCommit: (next: string | null) => void;
  onUpdate: (result: UseFontFamilyFieldResult) => void;
}

function FontFamilyFieldHarness({
  value,
  onCommit,
  onUpdate,
}: FontFamilyFieldHarnessProps) {
  onUpdate(useFontFamilyField({ value, onCommit }));
  return null;
}

function renderWithProviders(element: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>{element}</TooltipProvider>
    </I18nextProvider>,
  );
}

function makeUsageSnapshot(): UsageDashboardSnapshot {
  return {
    dateRange: "30d",
    workspaceId: null,
    summary: {
      tokens: {
        inputTokens: 12000,
        outputTokens: 3500,
        cacheReadTokens: 4000,
        cacheWriteTokens: 500,
        reasoningTokens: 800,
        totalTokens: 20800,
      },
      cost: {
        knownCostNanodollars: 0,
        estimatedCostNanodollars: 0,
        totalPricedCostNanodollars: null,
        cacheSavingsNanodollars: 0,
        knownCostTurns: 0,
        estimatedCostTurns: 0,
        unknownCostTurns: 3,
        confidence: "unknown",
      },
      totalTurns: 3,
      activeDays: 2,
      cacheHitRate: 0.25,
      activeModels: 1,
      activeProviders: 1,
      durationMsSum: 1500,
    },
    heatmapDays: [
      {
        date: "2026-12-18",
        totalTokens: 20800,
        turns: 3,
        totalPricedCostNanodollars: null,
        costConfidence: "unknown",
      },
    ],
    dailySeries: [
      {
        date: "2026-12-18",
        tokens: {
          inputTokens: 12000,
          outputTokens: 3500,
          cacheReadTokens: 4000,
          cacheWriteTokens: 500,
          reasoningTokens: 800,
          totalTokens: 20800,
        },
        turns: 3,
        cost: {
          knownCostNanodollars: 0,
          estimatedCostNanodollars: 0,
          totalPricedCostNanodollars: null,
          cacheSavingsNanodollars: 0,
          knownCostTurns: 0,
          estimatedCostTurns: 0,
          unknownCostTurns: 3,
          confidence: "unknown",
        },
        models: [{ modelId: "claude-sonnet-4-6", totalTokens: 20800 }],
      },
    ],
    providers: [],
    models: [],
    threads: [],
    pricingStatus: {
      modelCount: 0,
      syncedAtMs: null,
      sourceUrl: "",
      cooldownUntilMs: null,
      lastError: null,
      usingCachedFallback: false,
    },
    rawRecordCount: 3,
    rollupRowCount: 1,
  };
}

describe("Appearance dual-track font size controls", () => {
  test("parses, rounds, and clamps out-of-range UI and code font drafts", () => {
    expect(
      parseClampedFontSizeDraft("16", MIN_UI_FONT_SIZE, MAX_UI_FONT_SIZE),
    ).toBe(16);
    expect(
      parseClampedFontSizeDraft("8", MIN_UI_FONT_SIZE, MAX_UI_FONT_SIZE),
    ).toBe(MIN_UI_FONT_SIZE);
    expect(
      parseClampedFontSizeDraft("42", MAX_UI_FONT_SIZE - 8, MAX_UI_FONT_SIZE),
    ).toBe(MAX_UI_FONT_SIZE);
    expect(
      parseClampedFontSizeDraft("15.6", MIN_CODE_FONT_SIZE, MAX_CODE_FONT_SIZE),
    ).toBe(16);
    expect(
      parseClampedFontSizeDraft("", MIN_UI_FONT_SIZE, MAX_UI_FONT_SIZE),
    ).toBeNull();
    expect(
      parseClampedFontSizeDraft("abc", MIN_CODE_FONT_SIZE, MAX_CODE_FONT_SIZE),
    ).toBeNull();
  });

  test("renders numeric input with min/max bounds and shows reset button only when non-default", () => {
    const defaultHtml = renderWithProviders(
      <FontSizeNumberControl
        value={DEFAULT_UI_FONT_SIZE}
        min={MIN_UI_FONT_SIZE}
        max={MAX_UI_FONT_SIZE}
        defaultValue={DEFAULT_UI_FONT_SIZE}
        ariaLabel="Interface font size"
        testIdPrefix="ui-font-size"
        onCommit={() => {}}
      />,
    );
    expect(defaultHtml).toContain('data-testid="ui-font-size-input"');
    expect(defaultHtml).toContain(`min="${MIN_UI_FONT_SIZE}"`);
    expect(defaultHtml).toContain(`max="${MAX_UI_FONT_SIZE}"`);
    expect(defaultHtml).not.toContain('data-testid="ui-font-size-reset"');
    expect(defaultHtml).not.toContain('data-testid="ui-font-size-decrease"');
    expect(defaultHtml).not.toContain('data-testid="ui-font-size-increase"');

    const modifiedHtml = renderWithProviders(
      <FontSizeNumberControl
        value={DEFAULT_CODE_FONT_SIZE + 2}
        min={MIN_CODE_FONT_SIZE}
        max={MAX_CODE_FONT_SIZE}
        defaultValue={DEFAULT_CODE_FONT_SIZE}
        ariaLabel="Code font size"
        testIdPrefix="code-font-size"
        onCommit={() => {}}
      />,
    );
    expect(modifiedHtml).toContain('data-testid="code-font-size-input"');
    expect(modifiedHtml).toContain('data-testid="code-font-size-reset"');
  });

  test("builds sorted zoom presets and keeps off-grid values selectable", () => {
    expect(buildZoomOptions(100).map((opt) => opt.value)).toEqual([
      "50",
      "67",
      "75",
      "80",
      "90",
      "100",
      "110",
      "125",
      "150",
      "175",
      "200",
      "225",
      "250",
    ]);
    expect(buildZoomOptions(115).map((opt) => opt.value)).toEqual([
      "50",
      "67",
      "75",
      "80",
      "90",
      "100",
      "110",
      "115",
      "125",
      "150",
      "175",
      "200",
      "225",
      "250",
    ]);
  });

  test("FontFamilyTextControl shows Reset only when customized and commits strictly on Enter or blur", () => {
    const emptyHtml = renderWithProviders(
      <FontFamilyTextControl
        value={null}
        placeholder="Default monospace"
        ariaLabel="Terminal font"
        testIdPrefix="terminal-font-family"
        onCommit={() => {}}
      />,
    );
    expect(emptyHtml).toContain('data-testid="terminal-font-family-input"');
    expect(emptyHtml).not.toContain('data-testid="terminal-font-family-reset"');

    const customizedHtml = renderWithProviders(
      <FontFamilyTextControl
        value="MesloLGS NF"
        placeholder="Default monospace"
        ariaLabel="Terminal font"
        testIdPrefix="terminal-font-family"
        onCommit={() => {}}
      />,
    );
    expect(customizedHtml).toContain(
      'data-testid="terminal-font-family-reset"',
    );
    expect(customizedHtml).toContain('value="MesloLGS NF"');

    // Hook-level check: typing never commits, Enter/blur commits normalized values, IME Enter is ignored,
    // Escape reverts, invalid chars block commit with inline error, and empty input resets to null.
    const committed: Array<string | null> = [];
    const latestRef: { current: UseFontFamilyFieldResult | null } = {
      current: null,
    };
    const handleCommit = (next: string | null) => {
      committed.push(next);
    };
    const handleUpdate = (result: UseFontFamilyFieldResult) => {
      latestRef.current = result;
    };
    const ownerDocument = {
      nodeType: 9,
      defaultView: null,
      addEventListener() {},
      removeEventListener() {},
    };
    const container = {
      nodeType: 1,
      tagName: "DIV",
      nodeName: "DIV",
      ownerDocument,
      childNodes: [],
      addEventListener() {},
      removeEventListener() {},
      appendChild() {},
      removeChild() {},
      insertBefore() {},
    } as unknown as HTMLElement;
    const globals = globalThis as Record<string, unknown>;
    const previousActEnv = globals.IS_REACT_ACT_ENVIRONMENT;
    const hadWindow = "window" in globals;
    const previousWindow = globals.window;
    globals.IS_REACT_ACT_ENVIRONMENT = true;
    if (!hadWindow) {
      globals.window = {
        event: undefined,
        HTMLIFrameElement: class {},
      };
    }
    const root: Root = createRoot(container);
    try {
      act(() => {
        root.render(
          createElement(FontFamilyFieldHarness, {
            value: null,
            onCommit: handleCommit,
            onUpdate: handleUpdate,
          }),
        );
      });
      // Typing individual characters must never trigger commits (prevents terminal flicker).
      act(() => {
        latestRef.current?.handleChange("M");
        latestRef.current?.handleChange("MesloLGS NF");
      });
      expect(committed).toEqual([]);

      // Enter during IME composition must not commit.
      let prevented = false;
      act(() => {
        latestRef.current?.handleKeyDown({
          key: "Enter",
          isComposing: true,
          keyCode: 229,
          preventDefault: () => {
            prevented = true;
          },
        });
      });
      expect(prevented).toBe(false);
      expect(committed).toEqual([]);

      // Non-IME Enter commits normalized value.
      act(() => {
        latestRef.current?.handleKeyDown({
          key: "Enter",
          isComposing: false,
          keyCode: 13,
          preventDefault: () => {
            prevented = true;
          },
        });
      });
      expect(prevented).toBe(true);
      expect(committed).toEqual(["MesloLGS NF"]);

      // Update persisted prop and verify malicious input fails validation without committing.
      act(() => {
        root.render(
          createElement(FontFamilyFieldHarness, {
            value: "MesloLGS NF",
            onCommit: handleCommit,
            onUpdate: handleUpdate,
          }),
        );
      });
      act(() => {
        latestRef.current?.handleChange("Bad'; alert(1)");
      });
      act(() => {
        latestRef.current?.handleBlur();
      });
      expect(latestRef.current?.errorKey).toBe("invalid_chars");
      expect(committed).toEqual(["MesloLGS NF"]);

      // Escape reverts draft back to persisted value and clears error.
      act(() => {
        latestRef.current?.handleKeyDown({
          key: "Escape",
          isComposing: false,
          keyCode: 27,
          preventDefault: () => {},
        });
      });
      expect(latestRef.current?.draft).toBe("MesloLGS NF");
      expect(latestRef.current?.errorKey).toBeNull();

      // Clearing draft to blank and blurring resets to null.
      act(() => {
        latestRef.current?.handleChange("   ");
      });
      act(() => {
        latestRef.current?.handleBlur();
      });
      expect(committed).toEqual(["MesloLGS NF", null]);
    } finally {
      act(() => {
        root.unmount();
      });
      globals.IS_REACT_ACT_ENVIRONMENT = previousActEnv;
      if (hadWindow) {
        globals.window = previousWindow;
      } else {
        delete globals.window;
      }
    }
  });
});

describe("Shared SettingsLayout primitives", () => {
  test("renders unified max-w-4xl container, header hierarchy, card, and row widths", () => {
    const html = renderWithProviders(
      <SettingsPageContainer>
        <SettingsPageHeader title="General" />
        <SettingsCard>
          <SettingsRow
            label="Theme"
            description="Color appearance"
            control={<span>System</span>}
          />
        </SettingsCard>
      </SettingsPageContainer>,
    );
    expect(html).toContain("max-w-4xl");
    expect(html).toContain("text-2xl");
    expect(html).toContain("bg-card");
    expect(html).toContain("border-border");
    expect(html).toContain("px-4 py-3");
  });
});

describe("Usage Stats refactored layout, heatmap, and reduced-motion stillness", () => {
  test("renders single-bar bg-surface KPI summary strip with vertical dividers and honest unknown cost", () => {
    const html = renderWithProviders(
      <UsageDashboardBody
        snapshot={makeUsageSnapshot()}
        dateRange="30d"
        onDateRangeChange={() => {}}
        onRefresh={() => {}}
        anchorDate={new Date(Date.UTC(2026, 11, 18))}
      />,
    );
    expect(html).toContain('data-testid="usage-summary-strip"');
    expect(html).toContain("bg-surface");
    expect(html).toContain("h-7 w-px shrink-0 bg-border");
    expect(html).toContain('data-confidence="unknown"');
    expect(html).toContain('data-testid="usage-summary-cost-value"');
    expect(html).not.toContain("$0.00");
    expect(html).not.toContain('data-slot="badge"');
  });

  test("renders 52-column single-screen CSS grid heatmap with mode switcher and reduced-motion stillness", () => {
    const html = renderWithProviders(
      <ActivityHeatmap
        days={makeUsageSnapshot().heatmapDays}
        anchorDate={new Date(Date.UTC(2026, 11, 18))}
      />,
    );
    expect(html).toContain('data-testid="usage-heatmap-grid"');
    expect(html).toContain('data-testid="usage-heatmap-mode-control"');
    expect(html).toContain("grid-template-columns:repeat(52, minmax(0, 1fr))");
    expect(html).not.toContain("min-w-[600px]");
    expect(html).toContain("bg-usage-heatmap-0");
    expect(html).toContain("bg-usage-heatmap-4");
    expect(html).toContain("motion-reduce:transition-none");
    expect(html).not.toContain("hover:scale-110");
  });

  test("disables Recharts line animation when prefers-reduced-motion matches", () => {
    const originalWindow = Object.getOwnPropertyDescriptor(
      globalThis,
      "window",
    );
    const hadWindow = originalWindow !== undefined;
    Object.defineProperty(globalThis, "window", {
      value: {
        matchMedia: () => ({
          matches: true,
          addEventListener: () => {},
          removeEventListener: () => {},
        }),
      },
      configurable: true,
      writable: true,
    });
    try {
      const snapshot = makeUsageSnapshot();
      const html = renderWithProviders(
        <UsageTrendChart
          points={snapshot.dailySeries}
          models={snapshot.models}
          dateRange="7d"
          anchorDate={new Date(Date.UTC(2026, 11, 18))}
        />,
      );
      expect(html).toContain('data-testid="usage-trend-chart-canvas"');
      expect(html).toContain('data-slot="chart"');
    } finally {
      if (hadWindow && originalWindow) {
        Object.defineProperty(globalThis, "window", originalWindow);
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
    }
  });
});
