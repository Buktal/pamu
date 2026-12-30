/**
 * Unit tests for `useHorizontalScrollFade` covering mount overflow tracking,
 * `deps` re-measurement, inner-child `ResizeObserver` observation and fallback,
 * `scrollToEnd` ordering, missing `ResizeObserver` resilience, and unmount cleanup.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  type HorizontalScrollFadeOptions,
  useHorizontalScrollFade,
} from "@/components/motion/useHorizontalScrollFade";

interface ScrollListenerEntry {
  listener: EventListenerOrEventListenerObject;
  options?: boolean | AddEventListenerOptions;
}

class FakeNode {
  nodeType: number;
  ownerDocument: FakeDocument;
  parentNode: FakeElement | null = null;
  childNodes: FakeNode[] = [];

  constructor(nodeType: number, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
}

class FakeTextNode extends FakeNode {
  nodeValue: string;

  constructor(text: string, ownerDocument: FakeDocument) {
    super(3, ownerDocument);
    this.nodeValue = text;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  nodeName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  scrollListeners: ScrollListenerEntry[] = [];
  scrollLeftWrites: number[] = [];
  scrollWidth = 0;
  clientWidth = 0;
  private _scrollLeft = 0;
  clampScrollLeft = false;

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName;
  }

  get scrollLeft(): number {
    return this._scrollLeft;
  }

  set scrollLeft(value: number) {
    this.scrollLeftWrites.push(value);
    if (this.clampScrollLeft) {
      const maxScroll = Math.max(0, this.scrollWidth - this.clientWidth);
      this._scrollLeft = Math.max(0, Math.min(value, maxScroll));
    } else {
      this._scrollLeft = value;
    }
  }

  get firstElementChild(): FakeElement | null {
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) return child;
    }
    return null;
  }

  get textContent(): string {
    return this.childNodes
      .map((child) =>
        child instanceof FakeTextNode
          ? child.nodeValue
          : child instanceof FakeElement
            ? child.textContent
            : "",
      )
      .join("");
  }

  set textContent(value: string) {
    this.childNodes = [];
    if (value) {
      this.appendChild(new FakeTextNode(value, this.ownerDocument));
    }
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(newNode: FakeNode, refNode: FakeNode | null): FakeNode {
    if (newNode.parentNode) {
      newNode.parentNode.removeChild(newNode);
    }
    newNode.parentNode = this;
    if (!refNode) {
      this.childNodes.push(newNode);
      return newNode;
    }
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) {
      this.childNodes.push(newNode);
    } else {
      this.childNodes.splice(idx, 0, newNode);
    }
    return newNode;
  }

  removeChild(child: FakeNode): FakeNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (type === "scroll") {
      this.scrollListeners.push({ listener, options });
    }
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void {
    if (type === "scroll") {
      this.scrollListeners = this.scrollListeners.filter(
        (entry) => entry.listener !== listener,
      );
    }
  }

  emitScroll(): void {
    for (const entry of [...this.scrollListeners]) {
      if (typeof entry.listener === "function") {
        entry.listener({ type: "scroll", target: this } as unknown as Event);
      } else {
        entry.listener.handleEvent({
          type: "scroll",
          target: this,
        } as unknown as Event);
      }
    }
  }

  querySelector(selector: string): FakeElement | null {
    const attrMatch = /^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/.exec(selector);
    for (const child of this.childNodes) {
      if (!(child instanceof FakeElement)) continue;
      if (attrMatch) {
        const [, attrName, attrVal] = attrMatch;
        if (attrName && child.getAttribute(attrName) === attrVal) {
          return child;
        }
      }
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
}

class FakeDocument {
  nodeType = 9;
  defaultView: Record<string, unknown>;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;

  constructor(defaultView: Record<string, unknown>) {
    this.defaultView = defaultView;
    this.documentElement = new FakeElement("html", this);
  }

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }

  createTextNode(text: string): FakeTextNode {
    return new FakeTextNode(text, this);
  }

  addEventListener(): void {}
  removeEventListener(): void {}
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];

  callback: ResizeObserverCallback;
  observed: unknown[] = [];
  disconnected = false;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }

  observe(target: Element): void {
    this.observed.push(target);
  }

  unobserve(target: Element): void {
    this.observed = this.observed.filter((item) => item !== target);
  }

  disconnect(): void {
    this.disconnected = true;
  }

  trigger(): void {
    this.callback([], this as unknown as ResizeObserver);
  }
}

interface TestDomEnv {
  container: FakeElement;
  root: Root;
  cleanup: () => void;
}

const activeCleanups: Array<() => void> = [];

function installTestDom(options?: {
  withResizeObserver?: boolean;
}): TestDomEnv {
  const withResizeObserver = options?.withResizeObserver ?? true;
  const savedDescriptors = {
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    document: Object.getOwnPropertyDescriptor(globalThis, "document"),
    ResizeObserver: Object.getOwnPropertyDescriptor(
      globalThis,
      "ResizeObserver",
    ),
    IS_REACT_ACT_ENVIRONMENT: Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT",
    ),
  };

  FakeResizeObserver.instances = [];
  class FakeUnusedDomNode {}
  const fakeWindow: Record<string, unknown> = {
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    Text: FakeTextNode,
    Document: FakeDocument,
    HTMLDocument: FakeDocument,
    HTMLIFrameElement: FakeUnusedDomNode,
    SVGElement: FakeUnusedDomNode,
    Comment: FakeUnusedDomNode,
    DocumentFragment: FakeUnusedDomNode,
    Event: FakeUnusedDomNode,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const fakeDocument = new FakeDocument(fakeWindow);
  fakeWindow.document = fakeDocument;

  Object.defineProperty(globalThis, "window", {
    value: fakeWindow,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: fakeDocument,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    value: true,
    configurable: true,
    writable: true,
  });

  if (withResizeObserver) {
    Object.defineProperty(globalThis, "ResizeObserver", {
      value: FakeResizeObserver,
      configurable: true,
      writable: true,
    });
  } else {
    Reflect.deleteProperty(globalThis, "ResizeObserver");
  }

  const container = fakeDocument.createElement("div");
  const root = createRoot(container as unknown as Element);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    act(() => {
      root.unmount();
    });
    for (const [key, descriptor] of Object.entries(savedDescriptors)) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  };

  activeCleanups.push(cleanup);
  return { container, root, cleanup };
}

afterEach(() => {
  while (activeCleanups.length > 0) {
    activeCleanups.pop()?.();
  }
});

interface ScrollFadeHarnessProps {
  options?: HorizontalScrollFadeOptions;
  hidden?: boolean;
  children?: ReactNode;
  onRender?: () => void;
  onElement?: (el: FakeElement) => void;
}

function DefaultScrollFadeHarness({
  onRender,
  onElement,
}: Pick<ScrollFadeHarnessProps, "onRender" | "onElement">) {
  onRender?.();
  const { scrollRef, fadeLeft, fadeRight } = useHorizontalScrollFade();
  return (
    <div
      ref={(node) => {
        scrollRef.current = node;
        if (node) {
          onElement?.(node as unknown as FakeElement);
        }
      }}
      data-fade-left={String(fadeLeft)}
      data-fade-right={String(fadeRight)}
    />
  );
}

function ScrollFadeHarness({
  options,
  hidden = false,
  children,
  onRender,
  onElement,
}: ScrollFadeHarnessProps) {
  onRender?.();
  const { scrollRef, fadeLeft, fadeRight } = useHorizontalScrollFade(options);
  if (hidden) return null;
  return (
    <div
      ref={(node) => {
        scrollRef.current = node;
        if (node) {
          onElement?.(node as unknown as FakeElement);
        }
      }}
      data-fade-left={String(fadeLeft)}
      data-fade-right={String(fadeRight)}
    >
      {children}
    </div>
  );
}

describe("useHorizontalScrollFade", () => {
  test("tracks initial overflow, scroll events, ResizeObserver updates, and cleans up on unmount", () => {
    const env = installTestDom();
    let capturedEl: FakeElement | null = null;
    let renderCount = 0;

    act(() => {
      env.root.render(
        <DefaultScrollFadeHarness
          onRender={() => {
            renderCount += 1;
          }}
          onElement={(fake) => {
            if (capturedEl !== fake) {
              capturedEl = fake;
              fake.clientWidth = 100;
              fake.scrollWidth = 220;
              fake.scrollLeft = 0;
            }
          }}
        />,
      );
    });

    const el = capturedEl as unknown as FakeElement;
    expect(el).toBeTruthy();
    expect(el.getAttribute("data-fade-left")).toBe("false");
    expect(el.getAttribute("data-fade-right")).toBe("true");
    expect(el.scrollListeners).toHaveLength(1);
    expect(el.scrollListeners[0]?.options).toEqual({ passive: true });
    expect(FakeResizeObserver.instances).toHaveLength(1);
    expect(FakeResizeObserver.instances[0]?.observed).toEqual([el]);

    const rendersBeforeMiddleScroll = renderCount;
    act(() => {
      el.scrollLeft = 50;
      el.emitScroll();
    });
    expect(el.getAttribute("data-fade-left")).toBe("true");
    expect(el.getAttribute("data-fade-right")).toBe("true");
    expect(renderCount).toBe(rendersBeforeMiddleScroll + 1);

    // Repeated scrolls within the same edge state bail out without continuing to re-render.
    act(() => {
      el.scrollLeft = 60;
      el.emitScroll();
    });
    const rendersAfterBailout = renderCount;
    act(() => {
      el.scrollLeft = 70;
      el.emitScroll();
      el.scrollLeft = 80;
      el.emitScroll();
    });
    expect(renderCount).toBe(rendersAfterBailout);

    // Reaching within 2px of the right edge clears fadeRight.
    act(() => {
      el.scrollLeft = 118;
      el.emitScroll();
    });
    expect(el.getAttribute("data-fade-left")).toBe("true");
    expect(el.getAttribute("data-fade-right")).toBe("false");

    // Shrinking content width via ResizeObserver clears both fades.
    act(() => {
      el.scrollLeft = 0;
      el.scrollWidth = 100;
      FakeResizeObserver.instances[0]?.trigger();
    });
    expect(el.getAttribute("data-fade-left")).toBe("false");
    expect(el.getAttribute("data-fade-right")).toBe("false");

    // Unmounting removes the scroll listener and disconnects ResizeObserver.
    act(() => {
      env.root.unmount();
    });
    expect(el.scrollListeners).toHaveLength(0);
    expect(FakeResizeObserver.instances[0]?.disconnected).toBe(true);
  });

  test("re-runs measurement and attaches listeners when deps change from empty to populated", () => {
    const env = installTestDom();
    let capturedEl: FakeElement | null = null;
    const renderDynamicTabs = (count: number) => (
      <ScrollFadeHarness
        hidden={count === 0}
        options={{ deps: [count] }}
        onElement={(fake) => {
          capturedEl = fake;
          fake.clientWidth = 100;
          fake.scrollWidth = count > 2 ? 260 : 80;
        }}
      />
    );

    // Initially returns null: scrollRef.current is null and no observer attaches.
    act(() => {
      env.root.render(renderDynamicTabs(0));
    });
    expect(capturedEl).toBeNull();
    expect(FakeResizeObserver.instances).toHaveLength(0);

    // Transitioning count to 1 mounts the container without overflow.
    act(() => {
      env.root.render(renderDynamicTabs(1));
    });
    expect(capturedEl).not.toBeNull();
    const el = capturedEl as unknown as FakeElement;
    expect(el.getAttribute("data-fade-left")).toBe("false");
    expect(el.getAttribute("data-fade-right")).toBe("false");
    expect(FakeResizeObserver.instances).toHaveLength(1);

    // Updating deps to 4 disconnects the previous observer and re-measures overflow.
    act(() => {
      env.root.render(renderDynamicTabs(4));
    });
    expect(FakeResizeObserver.instances[0]?.disconnected).toBe(true);
    expect(FakeResizeObserver.instances).toHaveLength(2);
    expect(el.scrollListeners).toHaveLength(1);
    expect(el.getAttribute("data-fade-right")).toBe("true");
  });

  test("observes matched observeChildSelector node and falls back to firstElementChild", () => {
    const env = installTestDom();
    let capturedEl: FakeElement | null = null;

    act(() => {
      env.root.render(
        <ScrollFadeHarness
          options={{ observeChildSelector: '[role="tablist"]' }}
          onElement={(fake) => {
            capturedEl = fake;
          }}
        >
          <span data-testid="leading" />
          <div role="tablist" />
        </ScrollFadeHarness>,
      );
    });

    const elWithTablist = capturedEl as unknown as FakeElement;
    const tablistNode = elWithTablist.querySelector('[role="tablist"]');
    expect(tablistNode).not.toBeNull();
    expect(FakeResizeObserver.instances).toHaveLength(1);
    expect(FakeResizeObserver.instances[0]?.observed).toEqual([
      elWithTablist,
      tablistNode,
    ]);

    // When the selector matches nothing, fall back to el.firstElementChild.
    act(() => {
      env.root.render(
        <ScrollFadeHarness
          options={{ observeChildSelector: '[role="missing"]' }}
          onElement={(fake) => {
            capturedEl = fake;
          }}
        >
          <div data-testid="fallback-first" />
          <div data-testid="second" />
        </ScrollFadeHarness>,
      );
    });

    const latestObserver =
      FakeResizeObserver.instances[FakeResizeObserver.instances.length - 1];
    expect(FakeResizeObserver.instances[0]?.disconnected).toBe(true);
    expect(latestObserver?.observed).toEqual([
      elWithTablist,
      elWithTablist.firstElementChild,
    ]);
  });

  test("scrollToEnd sets scrollLeft to scrollWidth before initial measurement and on deps change", () => {
    const env = installTestDom();
    let capturedEl: FakeElement | null = null;
    const renderBreadcrumb = (segmentKey: string) => (
      <ScrollFadeHarness
        options={{ deps: [segmentKey], scrollToEnd: true }}
        onElement={(fake) => {
          capturedEl = fake;
          fake.clampScrollLeft = true;
          fake.clientWidth = 100;
          fake.scrollWidth = segmentKey === "short" ? 80 : 300;
        }}
      />
    );

    act(() => {
      env.root.render(renderBreadcrumb("a/b/c/d"));
    });

    const el = capturedEl as unknown as FakeElement;
    // scrollLeft was set to scrollWidth (300) and clamped to 200 BEFORE update(),
    // so fadeLeft is true and fadeRight is false on the initial measurement.
    expect(el.scrollLeftWrites).toEqual([300]);
    expect(el.scrollLeft).toBe(200);
    expect(el.getAttribute("data-fade-left")).toBe("true");
    expect(el.getAttribute("data-fade-right")).toBe("false");

    // Changing segmentKey re-runs scrollToEnd and updates edges.
    act(() => {
      env.root.render(renderBreadcrumb("short"));
    });
    expect(el.scrollLeftWrites).toEqual([300, 80]);
    expect(el.scrollLeft).toBe(0);
    expect(el.getAttribute("data-fade-left")).toBe("false");
    expect(el.getAttribute("data-fade-right")).toBe("false");
  });

  test("works cleanly when ResizeObserver is unavailable", () => {
    const env = installTestDom({ withResizeObserver: false });
    let capturedEl: FakeElement | null = null;

    act(() => {
      env.root.render(
        <ScrollFadeHarness
          options={{ observeChildSelector: '[role="tablist"]' }}
          onElement={(fake) => {
            capturedEl = fake;
            fake.clientWidth = 100;
            fake.scrollWidth = 250;
          }}
        >
          <div role="tablist" />
        </ScrollFadeHarness>,
      );
    });

    const el = capturedEl as unknown as FakeElement;
    expect(el.getAttribute("data-fade-left")).toBe("false");
    expect(el.getAttribute("data-fade-right")).toBe("true");
    expect(el.scrollListeners).toHaveLength(1);

    act(() => {
      el.scrollLeft = 40;
      el.emitScroll();
    });
    expect(el.getAttribute("data-fade-left")).toBe("true");
    expect(el.getAttribute("data-fade-right")).toBe("true");

    act(() => {
      env.root.unmount();
    });
    expect(el.scrollListeners).toHaveLength(0);
  });
});
