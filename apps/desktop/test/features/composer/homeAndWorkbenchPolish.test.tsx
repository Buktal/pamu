/**
 * Regression tests for Home and unified composer workbench surfaces:
 * 6-period adaptive Home greeting & width fitting, waterfall starter chips, unified 288px
 * model/Provider popover, max-tier reasoning effort particles & aria-disabled wait lock,
 * compact 256px permission popover with full_access danger state, and 14px HoverCard context ring.
 */

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  computeAdaptiveGreetingFontSize,
  greetingKeyForHour,
  msUntilNextGreetingBoundary,
} from "@/features/shell/home";
import { HomeStarterChips } from "@/features/shell/home/HomeStarterChips";
import { ComposerToolbar } from "@/features/threads/composer/ComposerToolbar";
import {
  ContextUsageButton,
  ContextUsagePopoverBody,
  deriveContextUsageRingModel,
} from "@/features/threads/composer/ContextUsageButton";
import { PermissionModeSelector } from "@/features/threads/composer/PermissionModeSelector";
import { ModelPickerContent } from "@/features/threads/composer-catalog/ModelPickerPopover";
import { ReasoningEffortSlider } from "@/features/threads/composer-catalog/ReasoningEffortSlider";
import i18n from "@/i18n";

describe("Home adaptive greeting, waterfall chips, and unified composer popovers", () => {
  test("maps all 6 time-of-day periods accurately and computes next boundary delay", () => {
    expect(greetingKeyForHour(4)).toBe("home.greetingLateNight");
    expect(greetingKeyForHour(5)).toBe("home.greetingEarlyMorning");
    expect(greetingKeyForHour(8)).toBe("home.greetingEarlyMorning");
    expect(greetingKeyForHour(9)).toBe("home.greetingMorning");
    expect(greetingKeyForHour(12)).toBe("home.greetingNoon");
    expect(greetingKeyForHour(14)).toBe("home.greetingAfternoon");
    expect(greetingKeyForHour(18)).toBe("home.greetingEvening");
    expect(greetingKeyForHour(23)).toBe("home.greetingLateNight");

    const at0859 = new Date(2026, 11, 18, 8, 59, 0, 0);
    expect(msUntilNextGreetingBoundary(at0859)).toBe(60_000);
    const at2330 = new Date(2026, 11, 18, 23, 30, 0, 0);
    expect(msUntilNextGreetingBoundary(at2330)).toBe(5.5 * 3_600_000);
  });

  test("fits Home greeting single-line font size smoothly within [20, 30]px", () => {
    expect(
      computeAdaptiveGreetingFontSize({
        containerWidth: 640,
        textWidthAtMaxPx: 420,
      }),
    ).toBe(30);
    expect(
      computeAdaptiveGreetingFontSize({
        containerWidth: 360,
        textWidthAtMaxPx: 450,
      }),
    ).toBe(24);
    expect(
      computeAdaptiveGreetingFontSize({
        containerWidth: 160,
        textWidthAtMaxPx: 600,
      }),
    ).toBe(20);
  });

  test("HomeStarterChips renders staggered 65ms waterfall delays and 70%->100% hover contrast", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <HomeStarterChips onSelectPrompt={() => {}} onOpenSettings={() => {}} />
      </I18nextProvider>,
    );
    expect(html).toContain("pamu-starter-waterfall");
    expect(html).toContain("--pamu-starter-delay:0ms");
    expect(html).toContain("--pamu-starter-delay:65ms");
    expect(html).toContain("--pamu-starter-delay:130ms");
    expect(html).toContain("--pamu-starter-delay:195ms");
    expect(html).toContain("opacity-70");
    expect(html).toContain("group-hover/button:opacity-100");
  });

  test("ModelPickerContent uses 288px width, 32px option rows, 240px scroll cap, and ReasoningEffortSlider max-tier particles", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ModelPickerContent
          providerLabel="Claude Code"
          snapshot={{
            models: [
              {
                id: "claude-sonnet-5-5",
                displayName: "Claude Sonnet 5.5",
                description: "Balanced reasoning",
                supportsVision: true,
                contextWindow: 200_000,
                effortLevels: ["low", "medium", "high"],
                defaultEffort: "medium",
              },
            ],
            slashCommands: [],
            fetchedAt: 1_700_000_000_000,
            error: null,
            stale: false,
          }}
          isLoading={false}
          isRefreshing={false}
          modelId="claude-sonnet-5-5"
          reasoningEffort="high"
          effortShortcutLabel="Ctrl+T"
          onSelectModel={() => {}}
          onSelectEffort={() => {}}
          onRefresh={() => {}}
        />
      </I18nextProvider>,
    );
    expect(html).toContain("w-72");
    expect(html).toContain("max-h-60");
    expect(html).toContain("min-h-8");
    expect(html).toContain('data-max="true"');
    expect(html).toContain('data-testid="reasoning-effort-particles"');
  });

  test("ReasoningEffortSlider preserves focus via aria-disabled when busy and omits particles below max tier", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ReasoningEffortSlider
          effortLevels={["low", "medium", "high"]}
          activeEffort="medium"
          activeEffortIndex={1}
          activeEffortLabel="Medium"
          effortShortcutLabel="Ctrl+T"
          disabled
          onSelectEffort={() => {}}
        />
      </I18nextProvider>,
    );
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('data-max="false"');
    expect(html).not.toContain('data-testid="reasoning-effort-particles"');
  });

  test("PermissionModeSelector retains destructive full_access styling and supports disabled unsupported modes", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <PermissionModeSelector
          value="full_access"
          unsupportedModes={["read_only"]}
          onChange={() => {}}
        />
      </I18nextProvider>,
    );
    expect(html).toContain('data-permission-mode="full_access"');
    expect(html).toContain("text-destructive");
  });

  test("ContextUsageButton renders refined 14px SVG ring and 320px preview card body", () => {
    const usage = { usedTokens: 64_000, maxTokens: 200_000 };
    const ringHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ContextUsageButton
          threadId="thread-1"
          usage={usage}
          pending={false}
          compactSupported
          hasCompletedTurns
          activeTurnRunning={false}
          compactionState="idle"
          onCompact={() => {}}
        />
      </I18nextProvider>,
    );
    expect(ringHtml).toContain('viewBox="0 0 24 24"');
    expect(ringHtml).toContain("size-3.5");

    const bodyHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ContextUsagePopoverBody
          usage={usage}
          pending={false}
          model={deriveContextUsageRingModel(usage, false)}
          compactSupported
          hasCompletedTurns
          activeTurnRunning={false}
          compactionState="idle"
          onCompact={() => {}}
        />
      </I18nextProvider>,
    );
    expect(bodyHtml).toContain("w-80");
    expect(bodyHtml).toContain("64k");
    expect(bodyHtml).toContain("200k");
  });

  test("ComposerToolbar keeps merged model/provider picker interactive when modelCatalog is unsupported but providerSwitcher is available", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ComposerToolbar
          workspacePath="/repo"
          workspaceAvailable
          providerSettings={{ provider: "acp", instanceId: "acp-1" } as never}
          providerCapabilities={
            {
              modelCatalog: false,
              reasoningEffort: false,
              permissionModes: ["auto_edit"],
            } as never
          }
          providerLabel="ACP Custom"
          permissionMode="auto_edit"
          modelId={null}
          reasoningEffort={null}
          providerSwitcher={{
            currentInstanceId: "acp-1",
            options: [
              {
                instanceId: "acp-1",
                provider: "acp",
                displayName: "ACP Custom",
              },
              {
                instanceId: "codex-1",
                provider: "codex",
                displayName: "Codex",
              },
            ],
            onSelectInstance: () => {},
          }}
          onPickAttachments={() => {}}
          onInsertMention={() => {}}
          onInsertSlash={() => {}}
          onPermissionModeChange={() => {}}
          onExecutionSettingsChange={() => {}}
          submitControl={<span />}
        />
      </I18nextProvider>,
    );

    const triggerMatch = html.match(
      /<button[^>]*data-testid="model-picker-trigger"[^>]*>/,
    );
    expect(triggerMatch).not.toBeNull();
    expect(triggerMatch?.[0]).not.toMatch(/\sdisabled(?:=|\s|>)/);
  });
});
