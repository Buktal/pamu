/**
 * Unit, SSR, and accessibility tests for ZoomableDialogShell viewport panning:
 * bounded offset clamping, keyboard pan shortcut resolution (including input/IME/alertdialog
 * suppression), ViewportPanPad localized labels and 24x24px target sizing, and shell wiring
 * across ImageLightboxDialog and MermaidZoomDialog.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  clampPanOffset,
  computeMaxPanOffset,
  measureViewportBounds,
  PAN_STEP,
  PAN_STEP_COARSE,
  resolveViewportPanAction,
} from "@/components/image-preview/useImageZoomPan";
import { ViewportPanPad } from "@/components/image-preview/ViewportPanPad";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";

const UI_ROOT = resolve(import.meta.dir, "..", "..", "ui");

function makeKeyEvent(
  key: string,
  overrides: Partial<{
    shiftKey: boolean;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    defaultPrevented: boolean;
    isComposing: boolean;
    keyCode: number;
    target: EventTarget;
  }> = {},
) {
  return {
    key,
    shiftKey: overrides.shiftKey ?? false,
    metaKey: overrides.metaKey ?? false,
    ctrlKey: overrides.ctrlKey ?? false,
    altKey: overrides.altKey ?? false,
    defaultPrevented: overrides.defaultPrevented ?? false,
    target: overrides.target ?? ({} as EventTarget),
    nativeEvent: {
      isComposing: overrides.isComposing ?? false,
      keyCode: overrides.keyCode ?? 0,
    } as KeyboardEvent,
  };
}

function makeFakeElement(closestMatch: string | null): EventTarget {
  const ctor = globalThis.Element;
  const fake = {
    closest(selector: string) {
      if (!closestMatch) return null;
      return selector.includes(closestMatch) ? fake : null;
    },
  };
  if (typeof ctor === "function") {
    Object.setPrototypeOf(fake, ctor.prototype);
  }
  return fake as unknown as EventTarget;
}

beforeEach(() => {
  resetAppStateForTests();
});

afterEach(async () => {
  await i18n.changeLanguage("en-US");
});

describe("useImageZoomPan bounds clamping and measurement", () => {
  test("computes symmetric bounds and clamps overflowing and fitting zoomed content", () => {
    const bounds = {
      viewportWidth: 800,
      viewportHeight: 600,
      contentWidth: 600,
      contentHeight: 400,
    };

    // At 100% or below, pan offset always resets to zero.
    expect(computeMaxPanOffset(1, bounds)).toBeNull();
    expect(computeMaxPanOffset(0.75, bounds)).toBeNull();
    expect(clampPanOffset({ x: 120, y: -80 }, 1, bounds)).toEqual({
      x: 0,
      y: 0,
    });

    // At 200%, scaled content is 1200x800 inside 800x600 -> max offset is 200x100.
    expect(computeMaxPanOffset(2, bounds)).toEqual({ x: 200, y: 100 });
    expect(clampPanOffset({ x: 500, y: -500 }, 2, bounds)).toEqual({
      x: 200,
      y: -100,
    });
    expect(clampPanOffset({ x: -120, y: 40 }, 2, bounds)).toEqual({
      x: -120,
      y: 40,
    });

    // At 125%, scaled content is 750x500 inside 800x600 -> bounded within viewport edges (25x50).
    expect(computeMaxPanOffset(1.25, bounds)).toEqual({ x: 25, y: 50 });
    expect(clampPanOffset({ x: 100, y: -100 }, 1.25, bounds)).toEqual({
      x: 25,
      y: -50,
    });

    // Unmeasured / null bounds preserve offset without collapsing to zero.
    expect(clampPanOffset({ x: 48, y: -48 }, 2, null)).toEqual({
      x: 48,
      y: -48,
    });
    expect(
      clampPanOffset({ x: 48, y: -48 }, 2, {
        viewportWidth: 0,
        viewportHeight: 0,
        contentWidth: 0,
        contentHeight: 0,
      }),
    ).toEqual({ x: 48, y: -48 });
  });

  test("measures viewport bounds using offsetWidth/Height with getBoundingClientRect fallback", () => {
    const viewport = {
      getBoundingClientRect: () => ({ width: 1000, height: 700 }),
    } as unknown as HTMLElement;
    const contentWithOffset = {
      offsetWidth: 640,
      offsetHeight: 480,
      getBoundingClientRect: () => ({ width: 1280, height: 960 }),
    } as unknown as HTMLElement;
    expect(measureViewportBounds(viewport, contentWithOffset, 2)).toEqual({
      viewportWidth: 1000,
      viewportHeight: 700,
      contentWidth: 640,
      contentHeight: 480,
    });

    const contentRectOnly = {
      offsetWidth: 0,
      offsetHeight: 0,
      getBoundingClientRect: () => ({ width: 1200, height: 800 }),
    } as unknown as HTMLElement;
    expect(measureViewportBounds(viewport, contentRectOnly, 2)).toEqual({
      viewportWidth: 1000,
      viewportHeight: 700,
      contentWidth: 600,
      contentHeight: 400,
    });

    expect(measureViewportBounds(null, contentWithOffset, 2)).toBeNull();
  });
});

describe("resolveViewportPanAction keyboard handling and suppression", () => {
  test("maps Arrow, Shift+Arrow, Home, and 0 to directional pan and recenter actions", () => {
    expect(resolveViewportPanAction(makeKeyEvent("ArrowUp"))).toEqual({
      type: "pan",
      dx: 0,
      dy: PAN_STEP,
    });
    expect(resolveViewportPanAction(makeKeyEvent("ArrowDown"))).toEqual({
      type: "pan",
      dx: 0,
      dy: -PAN_STEP,
    });
    expect(resolveViewportPanAction(makeKeyEvent("ArrowLeft"))).toEqual({
      type: "pan",
      dx: PAN_STEP,
      dy: 0,
    });
    expect(resolveViewportPanAction(makeKeyEvent("ArrowRight"))).toEqual({
      type: "pan",
      dx: -PAN_STEP,
      dy: 0,
    });

    expect(
      resolveViewportPanAction(makeKeyEvent("ArrowUp", { shiftKey: true })),
    ).toEqual({
      type: "pan",
      dx: 0,
      dy: PAN_STEP_COARSE,
    });
    expect(
      resolveViewportPanAction(makeKeyEvent("ArrowRight", { shiftKey: true })),
    ).toEqual({
      type: "pan",
      dx: -PAN_STEP_COARSE,
      dy: 0,
    });

    expect(resolveViewportPanAction(makeKeyEvent("Home"))).toEqual({
      type: "reset",
    });
    expect(resolveViewportPanAction(makeKeyEvent("0"))).toEqual({
      type: "reset",
    });
  });

  test("suppresses keyboard panning for modifiers, IME composition, editable inputs, alertdialog, and non-pan keys", () => {
    expect(
      resolveViewportPanAction(makeKeyEvent("ArrowUp", { metaKey: true })),
    ).toBeNull();
    expect(
      resolveViewportPanAction(makeKeyEvent("0", { ctrlKey: true })),
    ).toBeNull();
    expect(
      resolveViewportPanAction(makeKeyEvent("ArrowLeft", { altKey: true })),
    ).toBeNull();
    expect(
      resolveViewportPanAction(
        makeKeyEvent("ArrowDown", { defaultPrevented: true }),
      ),
    ).toBeNull();
    expect(
      resolveViewportPanAction(makeKeyEvent("ArrowUp", { isComposing: true })),
    ).toBeNull();
    expect(
      resolveViewportPanAction(makeKeyEvent("ArrowUp", { keyCode: 229 })),
    ).toBeNull();

    // Unhandled keys pass through so caller shortcuts (Mod+Z, Delete, Backspace) keep working.
    expect(
      resolveViewportPanAction(makeKeyEvent("z", { metaKey: true })),
    ).toBeNull();
    expect(resolveViewportPanAction(makeKeyEvent("Delete"))).toBeNull();
    expect(resolveViewportPanAction(makeKeyEvent("Backspace"))).toBeNull();

    // Suppress when target is inside input, textarea, contenteditable, or alertdialog.
    const savedElement = globalThis.Element;
    if (typeof globalThis.Element !== "function") {
      Object.defineProperty(globalThis, "Element", {
        value: class FakeElementBase {},
        configurable: true,
        writable: true,
      });
    }
    try {
      for (const selector of [
        "input",
        "textarea",
        '[contenteditable="true"]',
        '[role="alertdialog"]',
      ]) {
        expect(
          resolveViewportPanAction(
            makeKeyEvent("ArrowLeft", { target: makeFakeElement(selector) }),
          ),
        ).toBeNull();
      }
      expect(
        resolveViewportPanAction(
          makeKeyEvent("ArrowLeft", { target: makeFakeElement(null) }),
        ),
      ).toEqual({
        type: "pan",
        dx: PAN_STEP,
        dy: 0,
      });
    } finally {
      if (savedElement) {
        Object.defineProperty(globalThis, "Element", {
          value: savedElement,
          configurable: true,
          writable: true,
        });
      } else {
        Reflect.deleteProperty(globalThis, "Element");
      }
    }
  });
});

describe("ViewportPanPad accessibility and ZoomableDialogShell integration", () => {
  test("renders bottom-right pan pad with five 24x24px buttons and localized labels in en-US and zh-CN", async () => {
    await i18n.changeLanguage("en-US");
    const enHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <ViewportPanPad onPan={() => {}} onResetPan={() => {}} />
        </TooltipProvider>
      </I18nextProvider>,
    );

    expect(enHtml).toContain('data-testid="zoomable-dialog-pan-pad"');
    expect(enHtml).toContain("bottom-4 right-4 z-20");
    expect(enHtml).toContain('aria-label="Pan controls"');
    for (const label of [
      "Pan up",
      "Pan down",
      "Pan left",
      "Pan right",
      "Center view",
    ]) {
      expect(enHtml).toContain(`aria-label="${label}"`);
    }
    // Every button uses icon-sm (size-6 = 24x24 CSS px, meeting WCAG 2.2 SC 2.5.8).
    const buttons = enHtml.match(/<button\b[^>]*>/g) ?? [];
    expect(buttons.length).toBe(5);
    for (const tag of buttons) {
      expect(tag).toContain("size-6");
    }

    await i18n.changeLanguage("zh-CN");
    const zhHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <ViewportPanPad disabled onPan={() => {}} onResetPan={() => {}} />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(zhHtml).toContain('aria-label="平移控制"');
    for (const label of [
      "向上平移",
      "向下平移",
      "向左平移",
      "向右平移",
      "居中视图",
    ]) {
      expect(zhHtml).toContain(`aria-label="${label}"`);
    }
    const disabledButtons = zhHtml.match(/<button\b[^>]*disabled[^>]*>/g) ?? [];
    expect(disabledButtons.length).toBe(5);
  });

  test("wires focusable viewport region and shared pan pad in ZoomableDialogShell without modal-specific pan code in MermaidZoomDialog", () => {
    const shellSrc = readFileSync(
      resolve(UI_ROOT, "components/image-preview/ZoomableDialogShell.tsx"),
      "utf8",
    );
    expect(shellSrc).toContain('role="region"');
    expect(shellSrc).toContain("tabIndex={0}");
    expect(shellSrc).toContain("focus-visible:outline-2");
    expect(shellSrc).toContain("ViewportPanPad");
    expect(shellSrc).toContain("onKeyDown={handleViewportKeyDown}");

    const lightboxSrc = readFileSync(
      resolve(UI_ROOT, "components/image-preview/ImageLightboxDialog.tsx"),
      "utf8",
    );
    expect(lightboxSrc).toContain(
      "panControlsDisabled={editor.draggingAnnotation || editor.pendingDiscard}",
    );

    const mermaidSrc = readFileSync(
      resolve(UI_ROOT, "components/markdown/code/MermaidZoomDialog.tsx"),
      "utf8",
    );
    expect(mermaidSrc).toContain("ZoomableDialogShell");
    expect(mermaidSrc).not.toContain("ViewportPanPad");
    expect(mermaidSrc).not.toContain("onKeyDown");
  });
});
