/**
 * Focused hook tests verifying `useFullViewFocusRestore` restores keyboard focus to the
 * Split-view Full-View toggle when exiting overlay or full-view conversation mode.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useFullViewFocusRestore } from "@/features/shell/useFullViewFocusRestore";

interface FakeFocusTarget {
  testId: string;
  focusedCount: number;
  getAttribute: (name: string) => string | null;
  focus: () => void;
}

function createFakeElement(testId: string): FakeFocusTarget {
  return {
    testId,
    focusedCount: 0,
    getAttribute: (name: string) => (name === "data-testid" ? testId : null),
    focus() {
      this.focusedCount += 1;
    },
  };
}

function createHookContainer(): HTMLElement {
  const ownerDocument = {
    nodeType: 9,
    defaultView: null,
    addEventListener() {},
    removeEventListener() {},
  };
  return {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    textContent: "",
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLElement;
}

function FocusRestoreHarness({
  overlay,
  fullConv,
  showRightSidePane,
  mainSheetWrap,
  sidePaneWrap,
}: {
  overlay: boolean;
  fullConv: boolean;
  showRightSidePane?: boolean;
  mainSheetWrap: HTMLDivElement;
  sidePaneWrap: HTMLDivElement;
}) {
  useFullViewFocusRestore({
    showFullViewOverlay: overlay,
    showFullViewConversation: fullConv,
    showRightSidePane,
    mainSheetWrapRef: { current: mainSheetWrap },
    sidePaneWrapRef: { current: sidePaneWrap },
  });
  return null;
}

describe("useFullViewFocusRestore", () => {
  let root: Root | null = null;
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalHTMLElement = globalThis.HTMLElement;
  const originalActFlag = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;

  afterEach(async () => {
    try {
      if (root) {
        await act(async () => {
          root?.unmount();
        });
      }
    } finally {
      root = null;
      if (originalDocument === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Object.defineProperty(globalThis, "document", {
          value: originalDocument,
          configurable: true,
          writable: true,
        });
      }
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        Object.defineProperty(globalThis, "window", {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
      }
      if (originalHTMLElement === undefined) {
        Reflect.deleteProperty(globalThis, "HTMLElement");
      } else {
        Object.defineProperty(globalThis, "HTMLElement", {
          value: originalHTMLElement,
          configurable: true,
          writable: true,
        });
      }
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = originalActFlag;
    }
  });

  test("round10: restores focus to side-pane-full-view-toggle when exiting overlay or full-view conversation", async () => {
    class FakeHTMLElement {
      getAttribute(_name: string): string | null {
        return null;
      }
      hasAttribute(_name: string): boolean {
        return false;
      }
      closest(_selector: string): unknown {
        return null;
      }
    }
    const body = Object.assign(new FakeHTMLElement(), {});
    const toggleBtn = Object.assign(
      new FakeHTMLElement(),
      createFakeElement("side-pane-full-view-toggle"),
    );
    const returnChip = Object.assign(
      new FakeHTMLElement(),
      createFakeElement("side-pane-return-to-conversation"),
    );
    const fakeDoc = {
      body,
      activeElement: returnChip as unknown,
      documentElement: {
        contains: (node: unknown) => node === body || node === toggleBtn,
      },
    };
    Object.defineProperty(globalThis, "HTMLElement", {
      value: FakeHTMLElement,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: { event: undefined, HTMLIFrameElement: class {} },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: fakeDoc,
      configurable: true,
      writable: true,
    });
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;

    const mainSheetWrap = {
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => [],
    } as unknown as HTMLDivElement;
    const sidePaneWrap = {
      contains: (node: unknown) => node === returnChip || node === toggleBtn,
      querySelector: (selector: string) =>
        selector.includes("side-pane-full-view-toggle") ? toggleBtn : null,
      querySelectorAll: () => [],
    } as unknown as HTMLDivElement;

    root = createRoot(createHookContainer());
    await act(async () => {
      root?.render(
        createElement(FocusRestoreHarness, {
          overlay: true,
          fullConv: false,
          mainSheetWrap,
          sidePaneWrap,
        }),
      );
    });
    fakeDoc.activeElement = returnChip;
    await act(async () => {
      root?.render(
        createElement(FocusRestoreHarness, {
          overlay: false,
          fullConv: false,
          mainSheetWrap,
          sidePaneWrap,
        }),
      );
    });
    expect(toggleBtn.focusedCount).toBe(1);

    await act(async () => {
      root?.render(
        createElement(FocusRestoreHarness, {
          overlay: false,
          fullConv: true,
          mainSheetWrap,
          sidePaneWrap,
        }),
      );
    });
    fakeDoc.activeElement = body;
    await act(async () => {
      root?.render(
        createElement(FocusRestoreHarness, {
          overlay: false,
          fullConv: false,
          mainSheetWrap,
          sidePaneWrap,
        }),
      );
    });
    expect(toggleBtn.focusedCount).toBe(2);
  });

  test("round11: restores focus to titlebar-toggle-side-pane when side pane closes and skips inert/hidden targets", async () => {
    class FakeHTMLElement {
      disabled = false;
      attrs: Record<string, string> = {};
      getAttribute(name: string): string | null {
        return this.attrs[name] ?? null;
      }
      hasAttribute(name: string): boolean {
        return name in this.attrs;
      }
      closest(selector: string): unknown {
        if (selector.includes("inert") && this.attrs.inert !== undefined) {
          return this;
        }
        if (
          selector.includes("aria-hidden") &&
          this.attrs["aria-hidden"] === "true"
        ) {
          return this;
        }
        return null;
      }
    }
    const inertBtn = Object.assign(
      new FakeHTMLElement(),
      createFakeElement("inert-btn"),
      { attrs: { inert: "" } },
    );
    const hiddenBtn = Object.assign(
      new FakeHTMLElement(),
      createFakeElement("hidden-btn"),
      { attrs: { "aria-hidden": "true" } },
    );
    const sidePaneToggle = Object.assign(
      new FakeHTMLElement(),
      createFakeElement("titlebar-toggle-side-pane"),
    );
    const body = Object.assign(new FakeHTMLElement(), {});
    const fakeDoc = {
      body,
      activeElement: body as unknown,
      querySelector: (selector: string) =>
        selector.includes("titlebar-toggle-side-pane") ? sidePaneToggle : null,
      querySelectorAll: () => [inertBtn, hiddenBtn],
      documentElement: {
        contains: (node: unknown) =>
          node === body ||
          node === inertBtn ||
          node === hiddenBtn ||
          node === sidePaneToggle,
      },
    };
    Object.defineProperty(globalThis, "HTMLElement", {
      value: FakeHTMLElement,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: { event: undefined, HTMLIFrameElement: class {} },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: fakeDoc,
      configurable: true,
      writable: true,
    });
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;

    const mainSheetWrap = {
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => [inertBtn, hiddenBtn],
    } as unknown as HTMLDivElement;
    const sidePaneWrap = {
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => [inertBtn, hiddenBtn],
    } as unknown as HTMLDivElement;

    root = createRoot(createHookContainer());
    await act(async () => {
      root?.render(
        createElement(FocusRestoreHarness, {
          overlay: true,
          fullConv: false,
          showRightSidePane: true,
          mainSheetWrap,
          sidePaneWrap,
        }),
      );
    });
    await act(async () => {
      root?.render(
        createElement(FocusRestoreHarness, {
          overlay: false,
          fullConv: false,
          showRightSidePane: false,
          mainSheetWrap,
          sidePaneWrap,
        }),
      );
    });
    expect(inertBtn.focusedCount).toBe(0);
    expect(hiddenBtn.focusedCount).toBe(0);
    expect(sidePaneToggle.focusedCount).toBe(1);
  });
});
