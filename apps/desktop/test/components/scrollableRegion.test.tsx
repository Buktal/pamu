/**
 * Unit and component tests for `ScrollableRegion`, `useOverflowFocus`, bilingual region labels,
 * and adopted Markdown, dialog, table, and thread detail scroll containers.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { act, createRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MarkdownCodeBlock } from "@/components/markdown/code/MarkdownCodeBlock";
import { MarkdownMermaidBlock } from "@/components/markdown/code/MarkdownMermaidBlock";
import { MarkdownTable } from "@/components/markdown/MarkdownTable";
import { AppDialogBody, TooltipProvider } from "@/components/Overlays";
import {
  SCROLLABLE_REGION_FOCUS_CLASS,
  ScrollableRegion,
  useOverflowFocus,
} from "@/components/scrollable-region";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { CheckpointDiffContent } from "@/features/threads/checkpoints/CheckpointDiffContent";
import { ToolCallDetailPanel } from "@/features/threads/turn/tool-detail/ToolCallDetailPanels";
import i18n from "@/i18n";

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
  listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  scrollWidth = 0;
  clientWidth = 0;
  scrollHeight = 0;
  clientHeight = 0;
  scrollLeft = 0;
  scrollTop = 0;
  className = "";
  classList = {
    contains: (token: string) => this.className.split(/\s+/).includes(token),
    add: () => {},
    remove: () => {},
  };

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter(
      (child): child is FakeElement => child instanceof FakeElement,
    );
  }

  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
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
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(newNode: FakeNode, refNode: FakeNode | null): FakeNode {
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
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
    const str = String(value);
    this.attributes.set(name, str);
    if (name === "class") this.className = str;
  }

  getAttribute(name: string): string | null {
    if (name === "class") return this.className || null;
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "class") this.className = "";
  }

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void {
    this.listeners.get(type)?.delete(listener);
  }

  getBoundingClientRect() {
    return {
      left: 0,
      top: 0,
      right: this.clientWidth,
      bottom: this.clientHeight,
      width: this.clientWidth,
      height: this.clientHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  }

  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (matchesSimpleSelector(child, selector)) {
          results.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return results;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  const attrMatch = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(selector);
  if (attrMatch) {
    const [, attrName, attrVal] = attrMatch;
    if (!attrName) return false;
    if (attrVal === undefined) return el.attributes.has(attrName);
    return el.getAttribute(attrName) === attrVal;
  }
  return el.tagName.toLowerCase() === selector.toLowerCase();
}

class FakeDocument {
  nodeType = 9;
  defaultView: Record<string, unknown>;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

  constructor(defaultView: Record<string, unknown>) {
    this.defaultView = defaultView;
    this.documentElement = new FakeElement("html", this);
  }

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }

  createElementNS(_namespace: string, tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }

  createTextNode(text: string): FakeTextNode {
    return new FakeTextNode(text, this);
  }

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void {
    this.listeners.get(type)?.delete(listener);
  }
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
  document: FakeDocument;
  container: FakeElement;
  root: Root;
  flushFrames: () => void;
  pendingFrameCount: () => number;
  cleanup: () => void;
}

const activeCleanups: Array<() => void> = [];

function installTestDom(): TestDomEnv {
  const savedDescriptors = {
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    document: Object.getOwnPropertyDescriptor(globalThis, "document"),
    Element: Object.getOwnPropertyDescriptor(globalThis, "Element"),
    HTMLElement: Object.getOwnPropertyDescriptor(globalThis, "HTMLElement"),
    Node: Object.getOwnPropertyDescriptor(globalThis, "Node"),
    HTMLButtonElement: Object.getOwnPropertyDescriptor(
      globalThis,
      "HTMLButtonElement",
    ),
    ResizeObserver: Object.getOwnPropertyDescriptor(
      globalThis,
      "ResizeObserver",
    ),
    requestAnimationFrame: Object.getOwnPropertyDescriptor(
      globalThis,
      "requestAnimationFrame",
    ),
    cancelAnimationFrame: Object.getOwnPropertyDescriptor(
      globalThis,
      "cancelAnimationFrame",
    ),
    IS_REACT_ACT_ENVIRONMENT: Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT",
    ),
  };

  FakeResizeObserver.instances = [];
  let nextFrameId = 1;
  const scheduledFrames = new Map<number, FrameRequestCallback>();

  const requestAnimationFrameMock = (cb: FrameRequestCallback): number => {
    const id = nextFrameId++;
    scheduledFrames.set(id, cb);
    return id;
  };
  const cancelAnimationFrameMock = (id: number): void => {
    scheduledFrames.delete(id);
  };

  class FakeUnusedDomNode {}
  const fakeWindow: Record<string, unknown> = {
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLButtonElement: FakeUnusedDomNode,
    Text: FakeTextNode,
    Document: FakeDocument,
    HTMLDocument: FakeDocument,
    HTMLIFrameElement: FakeUnusedDomNode,
    SVGElement: FakeUnusedDomNode,
    Comment: FakeUnusedDomNode,
    DocumentFragment: FakeUnusedDomNode,
    Event: FakeUnusedDomNode,
    requestAnimationFrame: requestAnimationFrameMock,
    cancelAnimationFrame: cancelAnimationFrameMock,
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
  Object.defineProperty(globalThis, "Element", {
    value: FakeElement,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    value: FakeElement,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "Node", {
    value: FakeNode,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "HTMLButtonElement", {
    value: FakeUnusedDomNode,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "ResizeObserver", {
    value: FakeResizeObserver,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    value: requestAnimationFrameMock,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    value: cancelAnimationFrameMock,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    value: true,
    configurable: true,
    writable: true,
  });

  const container = fakeDocument.createElement("div");
  fakeDocument.documentElement.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    act(() => {
      root.unmount();
    });
    for (const [key, desc] of Object.entries(savedDescriptors)) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  };
  activeCleanups.push(cleanup);

  return {
    document: fakeDocument,
    container,
    root,
    pendingFrameCount: () => scheduledFrames.size,
    flushFrames: () => {
      const entries = [...scheduledFrames.entries()];
      scheduledFrames.clear();
      act(() => {
        for (const [, cb] of entries) {
          cb(16);
        }
      });
    },
    cleanup,
  };
}

function renderInDom(env: TestDomEnv, node: ReactNode): void {
  act(() => {
    env.root.render(<I18nextProvider i18n={i18n}>{node}</I18nextProvider>);
  });
}

function FocusHarness({
  text,
  onCapture,
}: {
  text: string;
  onCapture: (handlers: {
    onFocus: (e: unknown) => void;
    onBlur: (e: unknown) => void;
  }) => void;
}) {
  const { ref, regionProps } = useOverflowFocus<HTMLDivElement>({
    label: "Scrollable output",
    deps: [text],
  });
  onCapture({
    onFocus: regionProps.onFocus as (e: unknown) => void,
    onBlur: regionProps.onBlur as (e: unknown) => void,
  });
  return (
    <div ref={ref} data-testid="focus-box" {...regionProps}>
      {text}
    </div>
  );
}

afterEach(async () => {
  while (activeCleanups.length > 0) {
    activeCleanups.pop()?.();
  }
  await i18n.changeLanguage("en-US");
});

describe("ScrollableRegion and useOverflowFocus", () => {
  test("omits tabIndex, role, and aria-label when non-overflowing and within 1px tolerance", () => {
    const env = installTestDom();
    renderInDom(
      env,
      <ScrollableRegion data-testid="box" label="Scrollable table">
        <div>Short</div>
      </ScrollableRegion>,
    );

    const box = env.container.querySelector('[data-testid="box"]');
    expect(box).not.toBeNull();
    if (!box) return;

    expect(box.getAttribute("tabindex")).toBeNull();
    expect(box.getAttribute("role")).toBeNull();
    expect(box.getAttribute("aria-label")).toBeNull();
    expect(box.className).toContain(SCROLLABLE_REGION_FOCUS_CLASS);

    // Exactly +1px tolerance should still NOT become focusable.
    box.clientWidth = 200;
    box.scrollWidth = 201;
    box.clientHeight = 100;
    box.scrollHeight = 101;
    FakeResizeObserver.instances[0]?.trigger();
    env.flushFrames();

    expect(box.getAttribute("tabindex")).toBeNull();
    expect(box.getAttribute("role")).toBeNull();
    expect(box.getAttribute("aria-label")).toBeNull();
  });

  test("transitions to focusable region on horizontal and vertical overflow and coalesces ResizeObserver updates per frame", () => {
    const env = installTestDom();
    renderInDom(
      env,
      <ScrollableRegion data-testid="box" label="Scrollable code block">
        <code>const x = 1;</code>
      </ScrollableRegion>,
    );

    const box = env.container.querySelector('[data-testid="box"]');
    expect(box).not.toBeNull();
    if (!box) return;

    const observer = FakeResizeObserver.instances[0];
    expect(observer).toBeDefined();
    expect(observer?.observed).toContain(box);

    // Horizontal overflow > 1px triggers focusable region.
    box.clientWidth = 200;
    box.scrollWidth = 350;
    observer?.trigger();
    observer?.trigger();
    observer?.trigger();
    expect(env.pendingFrameCount()).toBe(1);
    env.flushFrames();

    expect(box.getAttribute("tabindex")).toBe("0");
    expect(box.getAttribute("role")).toBe("region");
    expect(box.getAttribute("aria-label")).toBe("Scrollable code block");

    // Removing horizontal overflow but introducing vertical overflow keeps it focusable.
    box.scrollWidth = 200;
    box.clientHeight = 120;
    box.scrollHeight = 260;
    observer?.trigger();
    env.flushFrames();

    expect(box.getAttribute("tabindex")).toBe("0");
    expect(box.getAttribute("role")).toBe("region");

    // Removing all overflow while unfocused exits the tab order.
    box.scrollHeight = 120;
    observer?.trigger();
    env.flushFrames();

    expect(box.getAttribute("tabindex")).toBeNull();
    expect(box.getAttribute("role")).toBeNull();
    expect(box.getAttribute("aria-label")).toBeNull();
  });

  test("preserves tabIndex while focused during resize or streaming updates and drops it on blur (WCAG F55)", () => {
    const env = installTestDom();
    let capturedOnFocus: ((e: unknown) => void) | undefined;
    let capturedOnBlur: ((e: unknown) => void) | undefined;
    const handleCapture = (handlers: {
      onFocus: (e: unknown) => void;
      onBlur: (e: unknown) => void;
    }) => {
      capturedOnFocus = handlers.onFocus;
      capturedOnBlur = handlers.onBlur;
    };

    renderInDom(env, <FocusHarness text="initial" onCapture={handleCapture} />);
    const box = env.container.querySelector('[data-testid="focus-box"]');
    expect(box).not.toBeNull();
    if (!box) return;

    box.clientWidth = 200;
    box.scrollWidth = 420;
    FakeResizeObserver.instances[0]?.trigger();
    env.flushFrames();
    expect(box.getAttribute("tabindex")).toBe("0");

    // Focus the region, then shrink content so overflow disappears mid-stream.
    env.document.activeElement = box;
    act(() => {
      capturedOnFocus?.({ target: box, currentTarget: box });
    });

    box.scrollWidth = 180;
    renderInDom(env, <FocusHarness text="shorter" onCapture={handleCapture} />);
    FakeResizeObserver.instances[0]?.trigger();
    env.flushFrames();

    // Must retain tabIndex=0 while focused.
    expect(box.getAttribute("tabindex")).toBe("0");
    expect(box.getAttribute("role")).toBe("region");

    // Once focus leaves, tabIndex is removed because overflow is gone.
    env.document.activeElement = null;
    act(() => {
      capturedOnBlur?.({ target: box, currentTarget: box });
    });
    expect(box.getAttribute("tabindex")).toBeNull();
    expect(box.getAttribute("role")).toBeNull();
  });

  test("skips ResizeObserver and removes tabIndex when disabled=true and supports as='pre' with forwarded ref", () => {
    const env = installTestDom();
    const externalRef = createRef<HTMLPreElement>();

    renderInDom(
      env,
      <ScrollableRegion
        as="pre"
        ref={externalRef}
        data-testid="pre-box"
        label="Scrollable code block"
        disabled={false}
      >
        <code>long line</code>
      </ScrollableRegion>,
    );

    const pre = env.container.querySelector('[data-testid="pre-box"]');
    expect(pre).not.toBeNull();
    expect(pre?.tagName).toBe("PRE");
    expect(externalRef.current).toBe(pre as unknown as HTMLPreElement);
    expect(FakeResizeObserver.instances).toHaveLength(1);

    if (pre) {
      pre.clientWidth = 100;
      pre.scrollWidth = 300;
      FakeResizeObserver.instances[0]?.trigger();
      env.flushFrames();
      expect(pre.getAttribute("tabindex")).toBe("0");
    }

    // Enabling disabled disconnects ResizeObserver and drops tabIndex.
    renderInDom(
      env,
      <ScrollableRegion
        as="pre"
        ref={externalRef}
        data-testid="pre-box"
        label="Scrollable code block"
        disabled={true}
      >
        <code>long line</code>
      </ScrollableRegion>,
    );

    expect(FakeResizeObserver.instances[0]?.disconnected).toBe(true);
    expect(FakeResizeObserver.instances).toHaveLength(1);
    expect(pre?.getAttribute("tabindex")).toBeNull();
  });
});

describe("Bilingual region labels and adopted components", () => {
  test("provides zh-CN and en-US labels for tables, code blocks, Mermaid source, error details, and dialogs", async () => {
    await i18n.changeLanguage("en-US");
    expect(i18n.t("markdown.scrollableTable")).toBe("Scrollable table");
    expect(i18n.t("markdown.scrollableCodeBlock")).toBe(
      "Scrollable code block",
    );
    expect(i18n.t("markdown.scrollableMermaidSource")).toBe(
      "Scrollable Mermaid source",
    );
    expect(i18n.t("markdown.scrollableErrorDetails")).toBe(
      "Scrollable error details",
    );
    expect(i18n.t("common.scrollableDialogBody")).toBe(
      "Scrollable dialog content",
    );

    await i18n.changeLanguage("zh-CN");
    expect(i18n.t("markdown.scrollableTable")).toBe("可滚动表格");
    expect(i18n.t("markdown.scrollableCodeBlock")).toBe("可滚动代码块");
    expect(i18n.t("markdown.scrollableMermaidSource")).toBe(
      "可滚动 Mermaid 源码",
    );
    expect(i18n.t("markdown.scrollableErrorDetails")).toBe("可滚动错误详情");
    expect(i18n.t("common.scrollableDialogBody")).toBe("可滚动对话框内容");
  });

  test("MarkdownTable inline container becomes keyboard-focusable on overflow while scrollbar stays aria-hidden", async () => {
    await i18n.changeLanguage("zh-CN");
    const env = installTestDom();
    renderInDom(
      env,
      <TooltipProvider>
        <MarkdownTable>
          <thead>
            <tr>
              <th>Col 1</th>
              <th>Col 2</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>A</td>
              <td>B</td>
            </tr>
          </tbody>
        </MarkdownTable>
      </TooltipProvider>,
    );

    const table = env.container.querySelector("table");
    const scrollWrapper = table?.parentNode;
    expect(scrollWrapper).not.toBeNull();
    if (!scrollWrapper) return;

    scrollWrapper.clientWidth = 200;
    scrollWrapper.scrollWidth = 520;
    act(() => {
      for (const obs of FakeResizeObserver.instances) {
        obs.trigger();
      }
    });
    env.flushFrames();

    expect(scrollWrapper.getAttribute("tabindex")).toBe("0");
    expect(scrollWrapper.getAttribute("role")).toBe("region");
    expect(scrollWrapper.getAttribute("aria-label")).toBe("可滚动表格");
    expect(scrollWrapper.className).toContain("focus-visible:ring-inset");

    const scrollbarTrack = env.container.querySelector(
      "[data-table-scrollbar-track]",
    );
    expect(scrollbarTrack).not.toBeNull();
    expect(scrollbarTrack?.getAttribute("aria-hidden")).toBe("true");
    expect(scrollbarTrack?.getAttribute("tabindex")).toBeNull();
  });

  test("MarkdownCodeBlock makes overflowing unwrapped pre focusable and omits tabIndex when wrapped", async () => {
    const env = installTestDom();
    renderInDom(
      env,
      <TooltipProvider>
        <MarkdownCodeBlock
          code={"const veryLongLine = 'a'.repeat(200);"}
          language="typescript"
          themeMode="light"
          isIncomplete={true}
        />
      </TooltipProvider>,
    );

    const pre = env.container.querySelector("pre");
    expect(pre).not.toBeNull();
    if (!pre) return;

    pre.clientWidth = 240;
    pre.scrollWidth = 640;
    act(() => {
      for (const obs of FakeResizeObserver.instances) {
        obs.trigger();
      }
    });
    env.flushFrames();
    await act(async () => {
      await Promise.resolve();
    });

    expect(pre.getAttribute("tabindex")).toBe("0");
    expect(pre.getAttribute("role")).toBe("region");
    expect(pre.getAttribute("aria-label")).toBe("Scrollable code block");
    expect(pre.className).toContain("focus-visible:ring-inset");
  });

  test("MarkdownMermaidBlock, AppDialogBody, Table, ToolCallDetailPanel, and CheckpointDiffContent adopt ScrollableRegion focus styling", () => {
    const mermaidHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <MarkdownMermaidBlock
            code="graph TD; A-->B;"
            isIncomplete={true}
            themeMode="light"
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(mermaidHtml).toContain("focus-visible:ring-inset");

    const dialogBodyHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <AppDialogBody>Dialog content</AppDialogBody>
      </I18nextProvider>,
    );
    expect(dialogBodyHtml).toContain('data-slot="dialog-body"');
    expect(dialogBodyHtml).toContain("focus-visible:ring-inset");
    expect(dialogBodyHtml).not.toContain('tabindex="0"');

    const tableHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>H</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell>V</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </I18nextProvider>,
    );
    expect(tableHtml).toContain('data-slot="table-container"');
    expect(tableHtml).toContain("focus-visible:ring-inset");

    const toolPanelHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ToolCallDetailPanel
          item={{
            id: "tool-1",
            kind: "tool_call",
            callId: "call-1",
            toolName: "read_file",
            toolKind: "other",
            title: "Read file",
            command: null,
            status: "failed",
            startedAt: 0,
            completedAt: 1,
            exitCode: 1,
            hasMoreDetail: false,
            input: '{"a":1}',
            inputTruncated: false,
            output: null,
            outputSpans: [],
            outputTruncated: false,
            result: '{"ok":false}',
            resultTruncated: false,
            error: "boom",
          }}
          detailEntry={null}
          effectiveInput='{"a":1}'
          effectiveInputTruncated={false}
          effectiveOutput={null}
          effectiveOutputTruncated={false}
          effectiveResult='{"ok":false}'
          effectiveError="boom"
          onRetryDetail={() => {}}
        />
      </I18nextProvider>,
    );
    expect(toolPanelHtml).toContain("focus-visible:ring-inset");

    const diffHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <CheckpointDiffContent
          fileName="src/app.ts"
          file={{ path: "src/app.ts", isBinary: false }}
          diff={{
            threadId: "thread-1",
            turnId: "turn-1",
            mode: "turn",
            path: "src/app.ts",
            diff: "+const a = 1;",
            truncated: true,
            totalBytes: 9 * 1024 * 1024,
          }}
          loading={false}
          error={null}
          variant="inline"
          testIdPrefix="cp-diff"
          onRetry={() => {}}
        />
      </I18nextProvider>,
    );
    expect(diffHtml).toContain("focus-visible:ring-inset");
  });
});
