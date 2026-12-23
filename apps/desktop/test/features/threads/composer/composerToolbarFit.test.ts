/**
 * Deterministic layout-measurement tests for `useComposerToolbarFit` / `fitComposerToolbar`.
 * Verifies full labels stay visible at `1120×740`, narrow `800×560` (and 1.3× i18n text expansion)
 * steps monotonically through `[data-composer-collapse-priority]` stages (permission label -> effort
 * label -> provider/model compact -> icon-only) with zero horizontal overflow, and widening restores
 * full labels cleanly.
 */
import { describe, expect, test } from "bun:test";
import {
  COMPOSER_COLLAPSE_PRIORITIES,
  fitComposerToolbar,
  measureComposerToolbarOverflow,
} from "@/features/threads/composer/useComposerToolbarFit";

interface MockControlNode {
  dataset: Record<string, string | undefined>;
  getBoundingClientRect: () => { width: number };
}

interface MockToolbarFixture {
  root: HTMLElement;
  permission: MockControlNode;
  effort: MockControlNode;
  provider: MockControlNode;
  model: MockControlNode;
  setRootWidth: (width: number) => void;
  setTextScale: (scale: number) => void;
}

// Builds a deterministic lightweight DOM-like toolbar fixture modeling real control widths at 1.0x and 1.3x i18n scale.
function createMockToolbarFixture(
  initialRootWidth: number,
  initialTextScale = 1.0,
): MockToolbarFixture {
  let rootWidth = initialRootWidth;
  let textScale = initialTextScale;
  const rootDataset: Record<string, string | undefined> = {};

  const permission: MockControlNode = {
    dataset: { composerCollapsePriority: "0" },
    getBoundingClientRect: () => ({
      width:
        permission.dataset.composerCompact === "true"
          ? 28
          : Math.round(138 * textScale),
    }),
  };
  const effort: MockControlNode = {
    dataset: { composerCollapsePriority: "1" },
    getBoundingClientRect: () => ({
      width:
        effort.dataset.composerCompact === "true"
          ? 0
          : Math.round(58 * textScale),
    }),
  };
  const provider: MockControlNode = {
    dataset: { composerCollapsePriority: "2" },
    getBoundingClientRect: () => ({
      width:
        provider.dataset.composerCompact === "true"
          ? 28
          : Math.round(132 * textScale),
    }),
  };
  const model: MockControlNode = {
    dataset: { composerCollapsePriority: "3" },
    getBoundingClientRect: () => ({
      width:
        rootDataset.composerModelIcon === "true" ||
        model.dataset.composerCompact === "true"
          ? 28
          : Math.round(188 * textScale),
    }),
  };

  const controls = [permission, effort, provider, model];
  const plusBtnWidth = 28;
  const sendBtnWidth = 28;
  const leadingGap = 4;
  const trailingGap = 6;
  const rootGap = 8;

  const leadingContentWidth = () =>
    plusBtnWidth + leadingGap + permission.getBoundingClientRect().width;
  const trailingWidth = () =>
    model.getBoundingClientRect().width +
    effort.getBoundingClientRect().width +
    provider.getBoundingClientRect().width +
    sendBtnWidth +
    trailingGap * 3;
  const leadingAvailableWidth = () =>
    Math.max(0, rootWidth - trailingWidth() - rootGap);

  const leadingAvailable = {
    getBoundingClientRect: () => ({ width: leadingAvailableWidth() }),
  };
  const leadingContent = {
    getBoundingClientRect: () => ({ width: leadingContentWidth() }),
  };
  const trailing = {
    getBoundingClientRect: () => ({ width: trailingWidth() }),
  };

  const root = {
    dataset: rootDataset,
    getBoundingClientRect: () => ({ width: rootWidth }),
    querySelector: (selector: string) => {
      if (selector === "[data-composer-leading-actions]")
        return leadingAvailable;
      if (selector === "[data-composer-leading-content]") return leadingContent;
      if (selector === "[data-composer-trailing-actions]") return trailing;
      if (selector === "[data-composer-provider-control]") return provider;
      if (selector === "[data-composer-model-control]") return model;
      return null;
    },
    querySelectorAll: (selector: string) => {
      if (selector === "[data-composer-collapse-priority]") return controls;
      return [];
    },
  } as unknown as HTMLElement;

  return {
    root,
    permission,
    effort,
    provider,
    model,
    setRootWidth: (width) => {
      rootWidth = width;
    },
    setTextScale: (scale) => {
      textScale = scale;
    },
  };
}

describe("useComposerToolbarFit deterministic collapse", () => {
  test("keeps full labels expanded at 1120x740 desktop width", () => {
    // At 1120x740 with 256px sidebar, composer interior toolbar width is ~680px.
    const fixture = createMockToolbarFixture(680, 1.0);
    fitComposerToolbar(fixture.root);

    expect(COMPOSER_COLLAPSE_PRIORITIES).toEqual(["0", "1", "2", "3"]);
    expect(fixture.permission.dataset.composerCompact).toBeUndefined();
    expect(fixture.effort.dataset.composerCompact).toBeUndefined();
    expect(fixture.provider.dataset.composerCompact).toBeUndefined();
    expect(fixture.model.dataset.composerCompact).toBeUndefined();
    expect(fixture.root.dataset.composerModelIcon).toBeUndefined();
    expect(fixture.root.dataset.composerProviderCompact).toBeUndefined();
    expect(measureComposerToolbarOverflow(fixture.root)).toBe(0);
  });

  test("steps monotonically through collapse priorities as width tightens and eliminates overflow", () => {
    const fixture = createMockToolbarFixture(520, 1.0);

    // Stage 1: slightly tight -> only priority 0 (permission mode label) collapses.
    fitComposerToolbar(fixture.root);
    expect(fixture.permission.dataset.composerCompact).toBe("true");
    expect(fixture.effort.dataset.composerCompact).toBeUndefined();
    expect(fixture.provider.dataset.composerCompact).toBeUndefined();
    expect(fixture.root.dataset.composerModelIcon).toBeUndefined();
    expect(measureComposerToolbarOverflow(fixture.root)).toBe(0);

    // Stage 2: narrower -> priority 0 + priority 1 (reasoning effort label) collapse.
    fixture.setRootWidth(440);
    fitComposerToolbar(fixture.root);
    expect(fixture.permission.dataset.composerCompact).toBe("true");
    expect(fixture.effort.dataset.composerCompact).toBe("true");
    expect(fixture.provider.dataset.composerCompact).toBeUndefined();
    expect(fixture.root.dataset.composerModelIcon).toBeUndefined();
    expect(measureComposerToolbarOverflow(fixture.root)).toBe(0);

    // Stage 3: narrow 800x560 window (~360px composer width with sidebar open) -> priority 2 (provider) collapses too.
    fixture.setRootWidth(340);
    fitComposerToolbar(fixture.root);
    expect(fixture.permission.dataset.composerCompact).toBe("true");
    expect(fixture.effort.dataset.composerCompact).toBe("true");
    expect(fixture.provider.dataset.composerCompact).toBe("true");
    expect(fixture.root.dataset.composerProviderCompact).toBe("true");
    expect(fixture.root.dataset.composerModelIcon).toBeUndefined();
    expect(measureComposerToolbarOverflow(fixture.root)).toBe(0);

    // Stage 4: ultra-narrow or 1.3x i18n text expansion -> collapses cleanly to icon-only model trigger with zero overflow.
    fixture.setRootWidth(220);
    fixture.setTextScale(1.3);
    fitComposerToolbar(fixture.root);
    expect(fixture.permission.dataset.composerCompact).toBe("true");
    expect(fixture.effort.dataset.composerCompact).toBe("true");
    expect(fixture.provider.dataset.composerCompact).toBe("true");
    expect(fixture.model.dataset.composerCompact).toBe("true");
    expect(fixture.root.dataset.composerModelIcon).toBe("true");
    expect(measureComposerToolbarOverflow(fixture.root)).toBe(0);

    // Widening back to 1120x740 restores full labels without stale compact attributes.
    fixture.setTextScale(1.0);
    fixture.setRootWidth(680);
    fitComposerToolbar(fixture.root);
    expect(fixture.permission.dataset.composerCompact).toBeUndefined();
    expect(fixture.effort.dataset.composerCompact).toBeUndefined();
    expect(fixture.provider.dataset.composerCompact).toBeUndefined();
    expect(fixture.model.dataset.composerCompact).toBeUndefined();
    expect(fixture.root.dataset.composerModelIcon).toBeUndefined();
    expect(fixture.root.dataset.composerProviderCompact).toBeUndefined();
    expect(measureComposerToolbarOverflow(fixture.root)).toBe(0);
  });

  test("handles 800x560 narrow window with 1.3x expanded i18n copy without horizontal overflow", () => {
    // At 800x560 with 256px sidebar and horizontal padding, composer inner width is ~472px.
    const fixture = createMockToolbarFixture(472, 1.3);
    fitComposerToolbar(fixture.root);
    expect(measureComposerToolbarOverflow(fixture.root)).toBe(0);
    expect(fixture.permission.dataset.composerCompact).toBe("true");
  });

  test("supports iconOnly mode collapsing immediately through all stages", () => {
    const fixture = createMockToolbarFixture(900, 1.0);
    fitComposerToolbar(fixture.root, { iconOnly: true });
    expect(fixture.permission.dataset.composerCompact).toBe("true");
    expect(fixture.effort.dataset.composerCompact).toBe("true");
    expect(fixture.provider.dataset.composerCompact).toBe("true");
    expect(fixture.model.dataset.composerCompact).toBe("true");
    expect(fixture.root.dataset.composerModelIcon).toBe("true");
  });
});
