/**
 * Render-count regression and repeatable benchmark tests for the desktop sidebar.
 * Verifies:
 * 1. Advancing the shared relative-time clock re-renders only leaf timestamps (0 SidebarWorkspaceList / WorkspaceSidebarGroup / SidebarThreadRow renders).
 * 2. Switching `activeThreadId` across workspaces re-renders only affected WorkspaceSidebarGroup and SidebarThreadRow instances.
 * 3. Closed thread and workspace context menus do not mount menu trees or allocate shared menu callbacks until opened.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import "@/i18n";
import type { Thread, Workspace } from "@pamu/contracts";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarWorkspaceList } from "@/features/shell/sidebar/Sidebar";
import { SidebarThreadRow } from "@/features/shell/sidebar/SidebarThreadRow";
import * as threadMenu from "@/features/shell/thread-menu";
import { evaluateSidebarThreadForkAvailability } from "@/features/threads/fork";
import * as workspaceUtils from "@/features/workspace/workspaceUtils";
import i18n from "@/i18n";
import * as formatLib from "@/lib/format";

type FakeEventListener = (event: FakeEvent) => void;

interface FakeEvent {
  type: string;
  target: FakeNode | null;
  srcElement?: FakeNode | null;
  currentTarget: FakeNode | null;
  bubbles: boolean;
  cancelable?: boolean;
  defaultPrevented: boolean;
  button?: number;
  buttons?: number;
  clientX?: number;
  clientY?: number;
  pageX?: number;
  pageY?: number;
  screenX?: number;
  screenY?: number;
  view?: FakeWindow | null;
  composedPath?: () => FakeNode[];
  preventDefault: () => void;
  stopPropagation: () => void;
  stopImmediatePropagation: () => void;
}

class FakeStyle {
  [key: string]: unknown;
  private props = new Map<string, string>();

  setProperty(name: string, value: string): void {
    this.props.set(name, String(value));
  }

  removeProperty(name: string): string {
    const prev = this.props.get(name) ?? "";
    this.props.delete(name);
    return prev;
  }

  getPropertyValue(name: string): string {
    return this.props.get(name) ?? "";
  }
}

class FakeNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  parentElement: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  attributes = new Map<string, string>();
  style = new FakeStyle();
  dataset: Record<string, string> = {};
  className = "";
  id = "";
  tabIndex = -1;
  private listeners = new Map<
    string,
    Set<{ fn: FakeEventListener; capture: boolean }>
  >();
  private _text = "";

  constructor(
    nodeType: number,
    nodeName: string,
    ownerDocument: FakeDocument,
    text = "",
  ) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.tagName = nodeName;
    this.ownerDocument = ownerDocument;
    this._text = text;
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

  get children(): FakeNode[] {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get nodeValue(): string | null {
    return this.nodeType === 3 || this.nodeType === 8 ? this._text : null;
  }

  set nodeValue(val: string | null) {
    this._text = val ?? "";
  }

  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._text;
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(val: string) {
    const str = String(val ?? "");
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._text = str;
      return;
    }
    this._text = "";
    this.childNodes = [];
    if (str.length > 0) {
      this.appendChild(this.ownerDocument.createTextNode(str));
    }
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    child.parentElement = this.nodeType === 1 ? this : null;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      child.parentElement = null;
    }
    return child;
  }

  insertBefore(newNode: FakeNode, refNode: FakeNode | null): FakeNode {
    if (newNode.parentNode) {
      newNode.parentNode.removeChild(newNode);
    }
    newNode.parentNode = this;
    newNode.parentElement = this.nodeType === 1 ? this : null;
    if (!refNode) {
      this.childNodes.push(newNode);
      return newNode;
    }
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) {
      this.childNodes.push(newNode);
    } else {
      this.childNodes.splice(idx, 0, newNode);
    }
    return newNode;
  }

  contains(other: FakeNode | null): boolean {
    let curr = other;
    while (curr) {
      if (curr === this) return true;
      curr = curr.parentNode;
    }
    return false;
  }

  setAttribute(name: string, value: string): void {
    const strVal = String(value);
    this.attributes.set(name, strVal);
    if (name === "class") this.className = strVal;
    if (name === "id") this.id = strVal;
  }

  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.setAttribute(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  addEventListener(
    type: string,
    listener: FakeEventListener,
    options?: boolean | { capture?: boolean },
  ): void {
    const capture =
      typeof options === "boolean" ? options : Boolean(options?.capture);
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add({ fn: listener, capture });
  }

  removeEventListener(
    type: string,
    listener: FakeEventListener,
    options?: boolean | { capture?: boolean },
  ): void {
    const capture =
      typeof options === "boolean" ? options : Boolean(options?.capture);
    const set = this.listeners.get(type);
    if (!set) return;
    for (const entry of set) {
      if (entry.fn === listener && entry.capture === capture) {
        set.delete(entry);
      }
    }
  }

  dispatchEvent(event: FakeEvent): boolean {
    event.target ??= this;
    event.srcElement ??= event.target;
    event.view ??= this.ownerDocument.defaultView;
    const path: FakeNode[] = [];
    let walk: FakeNode | null = this;
    while (walk) {
      path.push(walk);
      walk = walk.parentNode;
    }
    event.composedPath ??= () => path;
    // Capture phase (root -> target)
    for (let i = path.length - 1; i >= 0; i -= 1) {
      const curr = path[i];
      if (!curr) continue;
      event.currentTarget = curr;
      const set = curr.listeners.get(event.type);
      if (set) {
        for (const entry of [...set]) {
          if (entry.capture) entry.fn(event);
        }
      }
    }
    // Bubble phase (target -> root)
    for (const curr of path) {
      event.currentTarget = curr;
      const set = curr.listeners.get(event.type);
      if (set) {
        for (const entry of [...set]) {
          if (!entry.capture) entry.fn(event);
        }
      }
      if (!event.bubbles) break;
    }
    return !event.defaultPrevented;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }

  getBoundingClientRect() {
    return {
      top: 0,
      left: 0,
      right: 100,
      bottom: 32,
      width: 100,
      height: 32,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  }

  getClientRects() {
    return [this.getBoundingClientRect()];
  }

  matches(selector: string): boolean {
    const testIdMatch = selector.match(/^\[data-testid="([^"]+)"\]$/);
    if (testIdMatch) {
      return this.getAttribute("data-testid") === testIdMatch[1];
    }
    return false;
  }

  closest(selector: string): FakeNode | null {
    let curr: FakeNode | null = this;
    while (curr) {
      if (curr.matches(selector)) return curr;
      curr = curr.parentNode;
    }
    return null;
  }

  querySelectorAllByTestId(testId: string): FakeNode[] {
    const matches: FakeNode[] = [];
    const visit = (node: FakeNode) => {
      if (node.getAttribute("data-testid") === testId) {
        matches.push(node);
      }
      for (const child of node.childNodes) {
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  findFirst(predicate: (node: FakeNode) => boolean): FakeNode | null {
    if (predicate(this)) return this;
    for (const child of this.childNodes) {
      const found = child.findFirst(predicate);
      if (found) return found;
    }
    return null;
  }

  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeNode[] {
    const testIdMatch = selector.match(/^\[data-testid="([^"]+)"\]$/);
    if (testIdMatch) {
      return this.querySelectorAllByTestId(testIdMatch[1]);
    }
    const attrMatch = selector.match(/^\[([^\]]+)\]$/);
    if (attrMatch) {
      const attrName = attrMatch[1];
      const matches: FakeNode[] = [];
      const visit = (node: FakeNode) => {
        if (node.hasAttribute(attrName)) {
          matches.push(node);
        }
        for (const child of node.childNodes) {
          visit(child);
        }
      };
      visit(this);
      return matches;
    }
    return [];
  }

  getAnimations(): unknown[] {
    return [];
  }

  getRootNode(): FakeNode {
    return this.ownerDocument;
  }
}

class FakeShadowRoot extends FakeNode {}
class FakeDocumentFragment extends FakeNode {}

class FakeDomEvent {
  type: string;
  constructor(type: string) {
    this.type = type;
  }
}

class FakeDOMRect {
  x: number;
  y: number;
  width: number;
  height: number;
  top: number;
  left: number;
  right: number;
  bottom: number;

  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.x = x;
    this.y = y;
    this.width = width;
    this.height = height;
    this.top = y;
    this.left = x;
    this.right = x + width;
    this.bottom = y + height;
  }

  static fromRect(rect?: {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
  }): FakeDOMRect {
    return new FakeDOMRect(rect?.x, rect?.y, rect?.width, rect?.height);
  }

  toJSON() {
    return {
      x: this.x,
      y: this.y,
      width: this.width,
      height: this.height,
      top: this.top,
      left: this.left,
      right: this.right,
      bottom: this.bottom,
    };
  }
}

class FakeWindow {
  document: FakeDocument;
  navigator = { userAgent: "BunTest", platform: "Linux" };
  innerWidth = 1280;
  innerHeight = 800;
  HTMLElement = FakeNode;
  Element = FakeNode;
  Node = FakeNode;
  SVGElement = FakeNode;
  ShadowRoot = FakeShadowRoot;
  DocumentFragment = FakeDocumentFragment;
  HTMLButtonElement = FakeNode;
  HTMLInputElement = FakeNode;
  HTMLTextAreaElement = FakeNode;
  HTMLSelectElement = FakeNode;
  HTMLAnchorElement = FakeNode;
  HTMLDivElement = FakeNode;
  HTMLSpanElement = FakeNode;
  HTMLIFrameElement = FakeNode;
  Text = FakeNode;
  Comment = FakeNode;
  Document = FakeDocument;
  Window = FakeWindow;
  Event = FakeDomEvent;
  UIEvent = FakeDomEvent;
  MouseEvent = FakeDomEvent;
  PointerEvent = FakeDomEvent;
  KeyboardEvent = FakeDomEvent;
  FocusEvent = FakeDomEvent;
  TouchEvent = FakeDomEvent;
  CustomEvent = FakeDomEvent;
  private listeners = new Map<string, Set<FakeEventListener>>();

  constructor(doc: FakeDocument) {
    this.document = doc;
  }

  addEventListener(type: string, listener: FakeEventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: FakeEventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: { type: string }): boolean {
    const set = this.listeners.get(event.type);
    if (set) {
      for (const fn of [...set]) {
        fn(event as unknown as FakeEvent);
      }
    }
    return true;
  }

  getComputedStyle() {
    return {
      getPropertyValue: () => "",
      overflow: "visible",
      overflowX: "visible",
      overflowY: "visible",
      position: "static",
      transform: "none",
      display: "block",
      visibility: "visible",
      direction: "ltr",
      fontSize: "14px",
      animationName: "none",
      animationDuration: "0s",
      animationDelay: "0s",
      transitionProperty: "none",
      transitionDuration: "0s",
      transitionDelay: "0s",
      willChange: "auto",
      contain: "none",
      filter: "none",
      backdropFilter: "none",
      perspective: "none",
      borderTopWidth: "0px",
      borderBottomWidth: "0px",
      borderLeftWidth: "0px",
      borderRightWidth: "0px",
      paddingTop: "0px",
      paddingBottom: "0px",
      paddingLeft: "0px",
      paddingRight: "0px",
      marginTop: "0px",
      marginBottom: "0px",
    };
  }

  matchMedia() {
    return {
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    };
  }

  requestAnimationFrame(cb: (t: number) => void): number {
    return setTimeout(() => cb(Date.now()), 0) as unknown as number;
  }

  cancelAnimationFrame(id: number): void {
    clearTimeout(id);
  }
}

class FakeDocument extends FakeNode {
  defaultView: FakeWindow;
  hidden = false;
  documentElement: FakeNode;
  head: FakeNode;
  body: FakeNode;
  activeElement: FakeNode | null = null;

  constructor() {
    // Pass placeholder then re-bind ownerDocument to self.
    super(9, "#document", null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.defaultView = new FakeWindow(this);
    this.documentElement = this.createElement("html");
    this.head = this.createElement("head");
    this.body = this.createElement("body");
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }

  createElement(tag: string): FakeNode {
    return new FakeNode(1, tag.toUpperCase(), this);
  }

  createElementNS(_ns: string, tag: string): FakeNode {
    return new FakeNode(1, tag.toUpperCase(), this);
  }

  createTextNode(text: string): FakeNode {
    return new FakeNode(3, "#text", this, text);
  }

  createComment(text: string): FakeNode {
    return new FakeNode(8, "#comment", this, text);
  }

  createDocumentFragment(): FakeNode {
    return new FakeNode(11, "#document-fragment", this);
  }

  getElementById(id: string): FakeNode | null {
    return this.findFirst((node) => node.id === id);
  }

  querySelectorAll(selector: string): FakeNode[] {
    const testIdMatch = selector.match(/^\[data-testid="([^"]+)"\]$/);
    if (testIdMatch) {
      return this.querySelectorAllByTestId(testIdMatch[1]);
    }
    return [];
  }
}

function createFakeEvent(
  type: string,
  extra: Partial<FakeEvent> = {},
): FakeEvent {
  const evt: FakeEvent = {
    type,
    target: null,
    currentTarget: null,
    bubbles: true,
    defaultPrevented: false,
    preventDefault() {
      evt.defaultPrevented = true;
    },
    stopPropagation() {},
    stopImmediatePropagation() {},
    ...extra,
  };
  return evt;
}

interface InstalledDom {
  document: FakeDocument;
  window: FakeWindow;
  container: FakeNode;
  cleanup: () => void;
}

function installFakeDom(): InstalledDom {
  const keys = [
    "window",
    "document",
    "HTMLElement",
    "Element",
    "Node",
    "SVGElement",
    "ShadowRoot",
    "DocumentFragment",
    "HTMLButtonElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLSelectElement",
    "HTMLAnchorElement",
    "HTMLDivElement",
    "HTMLSpanElement",
    "Text",
    "Comment",
    "Document",
    "Window",
    "DOMRect",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "ResizeObserver",
    "MutationObserver",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const doc = new FakeDocument();
  const win = doc.defaultView;
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  const overrides: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: doc,
    HTMLElement: FakeNode,
    Element: FakeNode,
    Node: FakeNode,
    SVGElement: FakeNode,
    ShadowRoot: FakeShadowRoot,
    DocumentFragment: FakeDocumentFragment,
    HTMLButtonElement: FakeNode,
    HTMLInputElement: FakeNode,
    HTMLTextAreaElement: FakeNode,
    HTMLSelectElement: FakeNode,
    HTMLAnchorElement: FakeNode,
    HTMLDivElement: FakeNode,
    HTMLSpanElement: FakeNode,
    Text: FakeNode,
    Comment: FakeNode,
    Document: FakeDocument,
    Window: FakeWindow,
    DOMRect: FakeDOMRect,
    getComputedStyle: () => win.getComputedStyle(),
    requestAnimationFrame: (cb: (t: number) => void) =>
      win.requestAnimationFrame(cb),
    cancelAnimationFrame: (id: number) => win.cancelAnimationFrame(id),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  };

  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      enumerable: true,
      value: overrides[key],
    });
  }

  return {
    document: doc,
    window: win,
    container,
    cleanup: () => {
      for (const [key, descriptor] of saved) {
        if (descriptor !== undefined) {
          Object.defineProperty(globalThis, key, descriptor);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

function makeWorkspace(id: string, name: string): Workspace {
  return {
    id,
    path: `/tmp/${id}`,
    name,
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1_750_000_000_000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  };
}

function makeThread(
  id: string,
  workspaceId: string,
  updatedAt: number,
): Thread {
  return {
    id,
    workspaceId,
    workspace: `/tmp/${workspaceId}`,
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "claude",
      instanceId: "claude-default",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "claude-default",
    instanceDisplayName: "Claude",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: `Thread ${id}`,
    isTitleLocked: false,
    nativeSessionId: `native-${id}`,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    sideChatParentThreadId: null,
    importSourceProviderId: null,
    isImportHistoryTruncated: false,
    importedAt: null,
    contextUsage: null,
    isContextUsagePending: false,
    permissionMode: "ask",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: updatedAt,
    updatedAt,
  };
}

function buildGroups(
  workspaceCount: number,
  threadsPerWorkspace: number,
  baseTime: number,
) {
  return Array.from({ length: workspaceCount }, (_, wIdx) => {
    const wsId = `ws-${wIdx + 1}`;
    const workspace = makeWorkspace(wsId, `Workspace ${wIdx + 1}`);
    const threads = Array.from({ length: threadsPerWorkspace }, (_, tIdx) =>
      makeThread(`t-${wIdx + 1}-${tIdx + 1}`, wsId, baseTime),
    );
    return { workspace, threads };
  });
}

const NOOP = () => {};
const NOOP_ASYNC = async () => {};
const NOOP_RENAME = async () => true;
const EMPTY_COLLAPSED: Record<string, boolean> = {};
const AVAILABLE_INSTANCES = new Set(["claude-default"]);

// Invokes a React synthetic event handler attached to a FakeNode via `__reactProps$*`.
function invokeReactHandler(
  node: FakeNode | null,
  propName: string,
  nativeEvent: FakeEvent,
): void {
  if (!node) {
    throw new Error(`Cannot invoke ${propName} on null node`);
  }
  const propsKey = Object.keys(node).find((key) =>
    key.startsWith("__reactProps$"),
  );
  if (!propsKey) {
    throw new Error(`No __reactProps$ found on node for ${propName}`);
  }
  const props = (node as unknown as Record<string, Record<string, unknown>>)[
    propsKey
  ];
  const handler = props?.[propName];
  if (typeof handler !== "function") {
    throw new Error(`No ${propName} handler found on node`);
  }
  nativeEvent.target ??= node;
  nativeEvent.currentTarget = node;
  const syntheticEvent = {
    ...nativeEvent,
    nativeEvent,
    isDefaultPrevented: () => nativeEvent.defaultPrevented,
    isPropagationStopped: () => false,
    persist() {},
  };
  (handler as (evt: unknown) => void)(syntheticEvent);
}

function TrackedSidebarWorkspaceList({
  groups,
  activeThreadId,
  onRender,
}: {
  groups: ReadonlyArray<{ workspace: Workspace; threads: Thread[] }>;
  activeThreadId: string | null;
  onRender: () => void;
}) {
  onRender();
  return createElement(SidebarWorkspaceList, {
    groups,
    collapsedIds: EMPTY_COLLAPSED,
    activeWorkspaceId: "ws-1",
    activeThreadId,
    availableInstanceIds: AVAILABLE_INSTANCES,
    forkingThreadId: null,
    exportingThreadId: null,
    locale: "zh-CN",
    platform: "macos",
    logFilePath: "/tmp/pamu.log",
    hostActionsAvailable: true,
    onToggleCollapse: NOOP,
    onSelectThread: NOOP,
    onQuickNewThread: NOOP,
    onReorderWorkspaces: NOOP,
    onRequestRemoveWorkspace: NOOP,
    onRenameThread: NOOP_RENAME,
    onForkThread: NOOP_ASYNC,
    onTogglePinThread: NOOP_ASYNC,
    onArchiveThread: NOOP_ASYNC,
    onExportThread: NOOP,
    onRequestDeleteThread: NOOP,
  });
}

const baseUiIsoLayoutEffectModule = (await import(
  ["@base-ui/utils", "useIsoLayoutEffect"].join("/")
)) as { useIsoLayoutEffect: typeof useLayoutEffect };

describe("Sidebar render isolation, memoization, and lazy context menus", () => {
  let dom: InstalledDom;
  let root: Root | null = null;
  let isoEffectSpy: ReturnType<typeof spyOn> | null = null;

  beforeEach(() => {
    dom = installFakeDom();
    isoEffectSpy = spyOn(
      baseUiIsoLayoutEffectModule,
      "useIsoLayoutEffect",
    ).mockImplementation(useLayoutEffect);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    isoEffectSpy?.mockRestore();
    isoEffectSpy = null;
    dom?.cleanup();
  });

  test("advancing the shared relative-time clock re-renders only leaf timestamps with zero group/row renders", async () => {
    const baseTime = Date.now() - 30_000;
    const groupSpy = spyOn(workspaceUtils, "sliceVisibleWorkspaceThreads");
    const rowSpy = spyOn(threadMenu, "useInlineThreadRename");
    const menuCallbacksSpy = spyOn(
      threadMenu,
      "buildSharedThreadMenuCallbacks",
    );
    const formatTimeSpy = spyOn(formatLib, "formatRelativeTime");

    try {
      const groups = buildGroups(3, 4, baseTime);
      let listRenderCount = 0;

      root = createRoot(dom.container as unknown as HTMLElement);
      act(() => {
        root?.render(
          createElement(
            I18nextProvider,
            { i18n },
            createElement(
              TooltipProvider,
              null,
              createElement(TrackedSidebarWorkspaceList, {
                groups,
                activeThreadId: "t-1-1",
                onRender: () => {
                  listRenderCount += 1;
                },
              }),
            ),
          ),
        );
      });

      // Initial mount: 1 list, 3 groups, 12 rows, 12 timestamp leaves, 0 closed menu callback builds.
      expect(listRenderCount).toBe(1);
      expect(groupSpy.mock.calls.length).toBe(3);
      expect(rowSpy.mock.calls.length).toBe(12);
      expect(menuCallbacksSpy.mock.calls.length).toBe(0);
      expect(formatTimeSpy.mock.calls.length).toBeGreaterThanOrEqual(12);

      const initialTimestamps = dom.container
        .querySelectorAllByTestId("sidebar-thread-timestamp")
        .map((n) => n.textContent);
      expect(initialTimestamps).toHaveLength(12);
      expect(initialTimestamps.every((text) => text === "刚刚")).toBe(true);

      // Reset counters before triggering a shared clock tick via window focus.
      listRenderCount = 0;
      groupSpy.mockClear();
      rowSpy.mockClear();
      menuCallbacksSpy.mockClear();
      formatTimeSpy.mockClear();

      // Advance wall clock by >1ms so sharedRelativeTimeClock detects a new timestamp on focus.
      await Bun.sleep(5);
      act(() => {
        dom.window.dispatchEvent({ type: "focus" });
      });

      // Only the 12 leaf timestamp spans re-rendered; list, groups, rows, and menus stayed untouched.
      expect(listRenderCount).toBe(0);
      expect(groupSpy.mock.calls.length).toBe(0);
      expect(rowSpy.mock.calls.length).toBe(0);
      expect(menuCallbacksSpy.mock.calls.length).toBe(0);
      expect(formatTimeSpy.mock.calls.length).toBe(12);
    } finally {
      groupSpy.mockRestore();
      rowSpy.mockRestore();
      menuCallbacksSpy.mockRestore();
      formatTimeSpy.mockRestore();
    }
  });

  test("switching activeThreadId across workspaces re-renders only affected groups and rows", () => {
    const baseTime = 1_750_000_000_000;
    const groupSpy = spyOn(workspaceUtils, "sliceVisibleWorkspaceThreads");
    const rowSpy = spyOn(threadMenu, "useInlineThreadRename");
    const menuCallbacksSpy = spyOn(
      threadMenu,
      "buildSharedThreadMenuCallbacks",
    );

    try {
      const groups = buildGroups(3, 4, baseTime);
      const sharedProps = {
        groups,
        collapsedIds: EMPTY_COLLAPSED,
        availableInstanceIds: AVAILABLE_INSTANCES,
        forkingThreadId: null,
        exportingThreadId: null,
        locale: "en-US",
        platform: "macos" as const,
        logFilePath: "/tmp/pamu.log",
        hostActionsAvailable: true,
        onToggleCollapse: NOOP,
        onSelectThread: NOOP,
        onQuickNewThread: NOOP,
        onReorderWorkspaces: NOOP,
        onRequestRemoveWorkspace: NOOP,
        onRenameThread: NOOP_RENAME,
        onForkThread: NOOP_ASYNC,
        onTogglePinThread: NOOP_ASYNC,
        onArchiveThread: NOOP_ASYNC,
        onExportThread: NOOP,
        onRequestDeleteThread: NOOP,
      };

      const renderTree = (activeWorkspaceId: string, activeThreadId: string) =>
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            TooltipProvider,
            null,
            createElement(SidebarWorkspaceList, {
              ...sharedProps,
              activeWorkspaceId,
              activeThreadId,
            }),
          ),
        );

      root = createRoot(dom.container as unknown as HTMLElement);
      act(() => {
        root?.render(renderTree("ws-1", "t-1-1"));
      });

      expect(groupSpy.mock.calls.length).toBe(3);
      expect(rowSpy.mock.calls.length).toBe(12);
      expect(menuCallbacksSpy.mock.calls.length).toBe(0);

      // Switch activeThreadId across workspaces: ws-1 (t-1-1) -> ws-2 (t-2-2).
      // ws-3 must not re-render; only t-1-1 and t-2-2 rows may re-render.
      groupSpy.mockClear();
      rowSpy.mockClear();
      menuCallbacksSpy.mockClear();

      act(() => {
        root?.render(renderTree("ws-2", "t-2-2"));
      });

      const renderedWorkspaceIds = groupSpy.mock.calls.map(
        (call) => call[0][0]?.workspaceId,
      );
      const renderedThreadIds = rowSpy.mock.calls.map(
        (call) => call[0].thread?.id,
      );

      expect(renderedWorkspaceIds).toEqual(["ws-1", "ws-2"]);
      expect(renderedThreadIds).toEqual(["t-1-1", "t-2-2"]);
      expect(menuCallbacksSpy.mock.calls.length).toBe(0);

      // Switch activeThreadId within the same workspace: ws-2 (t-2-2) -> ws-2 (t-2-4).
      // Only ws-2 and the two affected rows (t-2-2, t-2-4) may re-render.
      groupSpy.mockClear();
      rowSpy.mockClear();

      act(() => {
        root?.render(renderTree("ws-2", "t-2-4"));
      });

      expect(
        groupSpy.mock.calls.map((call) => call[0][0]?.workspaceId),
      ).toEqual(["ws-2"]);
      expect(rowSpy.mock.calls.map((call) => call[0].thread?.id)).toEqual([
        "t-2-2",
        "t-2-4",
      ]);
    } finally {
      groupSpy.mockRestore();
      rowSpy.mockRestore();
      menuCallbacksSpy.mockRestore();
    }
  });

  test("does not mount ThreadActionContextMenuContent while closed, and mounts items/submenus on open", () => {
    const baseTime = 1_750_000_000_000;
    const workspace = makeWorkspace("ws-1", "Workspace 1");
    const thread = makeThread("t-menu-1", "ws-1", baseTime);
    const menuCallbacksSpy = spyOn(
      threadMenu,
      "buildSharedThreadMenuCallbacks",
    );

    try {
      root = createRoot(dom.container as unknown as HTMLElement);
      act(() => {
        root?.render(
          createElement(
            I18nextProvider,
            { i18n },
            createElement(
              TooltipProvider,
              null,
              createElement(SidebarThreadRow, {
                thread,
                workspace,
                isSelected: false,
                platform: "macos",
                logFilePath: "/tmp/pamu.log",
                hostActionsAvailable: true,
                workspaceAvailable: true,
                isGitRepo: true,
                resolveForkAvailability: (targetThread, targetWorkspace) =>
                  evaluateSidebarThreadForkAvailability({
                    thread: targetThread,
                    workspace: targetWorkspace,
                    availableInstanceIds: AVAILABLE_INSTANCES,
                  }),
                locale: "en-US",
                nowMs: baseTime + 60_000,
                onSelect: NOOP,
                onRename: NOOP_RENAME,
                onFork: NOOP_ASYNC,
                onTogglePin: NOOP_ASYNC,
                onArchive: NOOP_ASYNC,
                onExport: NOOP,
                onRequestDelete: NOOP,
              }),
            ),
          ),
        );
      });

      // Closed state: zero callback builds and zero thread-menu-* elements mounted.
      expect(menuCallbacksSpy.mock.calls.length).toBe(0);
      expect(
        dom.document.querySelectorAllByTestId("thread-menu-pin"),
      ).toHaveLength(0);
      expect(
        dom.document.querySelectorAllByTestId("thread-menu-delete"),
      ).toHaveLength(0);

      // Right-click the row trigger to open the context menu.
      const trigger = dom.container.findFirst(
        (node) => node.getAttribute("data-slot") === "context-menu-trigger",
      );
      expect(trigger).not.toBeNull();

      act(() => {
        invokeReactHandler(
          trigger,
          "onContextMenu",
          createFakeEvent("contextmenu", {
            button: 2,
            clientX: 40,
            clientY: 20,
          }),
        );
      });

      // Open state: menu callbacks built once and expected items + submenus are mounted.
      expect(menuCallbacksSpy.mock.calls.length).toBe(1);
      expect(
        dom.document.querySelectorAllByTestId("thread-menu-pin"),
      ).toHaveLength(1);
      expect(
        dom.document.querySelectorAllByTestId("thread-menu-rename"),
      ).toHaveLength(1);
      expect(
        dom.document.querySelectorAllByTestId("sidebar-fork-submenu-trigger"),
      ).toHaveLength(1);
      expect(
        dom.document.querySelectorAllByTestId("thread-menu-archive"),
      ).toHaveLength(1);
      expect(
        dom.document.querySelectorAllByTestId("thread-menu-export-sub"),
      ).toHaveLength(1);
      expect(
        dom.document.querySelectorAllByTestId("thread-menu-delete"),
      ).toHaveLength(1);
    } finally {
      menuCallbacksSpy.mockRestore();
    }
  });

  test("defers WorkspaceContextMenuContent until the workspace header context menu opens", () => {
    const baseTime = Date.now() - 60_000;
    const groups = buildGroups(2, 2, baseTime);

    root = createRoot(dom.container as unknown as HTMLElement);
    act(() => {
      root?.render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            TooltipProvider,
            null,
            createElement(SidebarWorkspaceList, {
              groups,
              collapsedIds: EMPTY_COLLAPSED,
              activeWorkspaceId: "ws-1",
              activeThreadId: "t-1-1",
              availableInstanceIds: AVAILABLE_INSTANCES,
              forkingThreadId: null,
              exportingThreadId: null,
              locale: "en-US",
              platform: "macos",
              logFilePath: "/tmp/pamu.log",
              hostActionsAvailable: true,
              onToggleCollapse: NOOP,
              onSelectThread: NOOP,
              onQuickNewThread: NOOP,
              onReorderWorkspaces: NOOP,
              onRequestRemoveWorkspace: NOOP,
              onRenameThread: NOOP_RENAME,
              onForkThread: NOOP_ASYNC,
              onTogglePinThread: NOOP_ASYNC,
              onArchiveThread: NOOP_ASYNC,
              onExportThread: NOOP,
              onRequestDeleteThread: NOOP,
            }),
          ),
        ),
      );
    });

    // Closed state: zero workspace-context-* items mounted.
    expect(
      dom.document.querySelectorAllByTestId(
        "workspace-context-remove-workspace",
      ),
    ).toHaveLength(0);
    expect(
      dom.document.querySelectorAllByTestId(
        "workspace-context-manage-worktrees",
      ),
    ).toHaveLength(0);

    // Open the first workspace header context menu.
    const headerTrigger = dom.container.findFirst(
      (node) => node.getAttribute("data-workspace-drag-handle") === "ws-1",
    );
    expect(headerTrigger).not.toBeNull();

    act(() => {
      invokeReactHandler(
        headerTrigger,
        "onContextMenu",
        createFakeEvent("contextmenu", {
          button: 2,
          clientX: 24,
          clientY: 16,
        }),
      );
    });

    expect(
      dom.document.querySelectorAllByTestId(
        "workspace-context-manage-worktrees",
      ),
    ).toHaveLength(1);
    expect(
      dom.document.querySelectorAllByTestId("workspace-context-move-up"),
    ).toHaveLength(1);
    expect(
      dom.document.querySelectorAllByTestId("workspace-context-move-down"),
    ).toHaveLength(1);
    expect(
      dom.document.querySelectorAllByTestId(
        "workspace-context-remove-workspace",
      ),
    ).toHaveLength(1);
  });

  test("repeatable multi-workspace benchmark records render counts across clock ticks and thread switches", async () => {
    const workspaceCount = 4;
    const threadsPerWorkspace = 5;
    const totalThreads = workspaceCount * threadsPerWorkspace;
    const baseTime = Date.now() - 30_000;
    const groups = buildGroups(workspaceCount, threadsPerWorkspace, baseTime);

    const groupSpy = spyOn(workspaceUtils, "sliceVisibleWorkspaceThreads");
    const rowSpy = spyOn(threadMenu, "useInlineThreadRename");
    const menuCallbacksSpy = spyOn(
      threadMenu,
      "buildSharedThreadMenuCallbacks",
    );
    const formatTimeSpy = spyOn(formatLib, "formatRelativeTime");

    try {
      const sharedProps = {
        groups,
        collapsedIds: EMPTY_COLLAPSED,
        availableInstanceIds: AVAILABLE_INSTANCES,
        forkingThreadId: null,
        exportingThreadId: null,
        locale: "en-US",
        platform: "macos" as const,
        logFilePath: "/tmp/pamu.log",
        hostActionsAvailable: true,
        onToggleCollapse: NOOP,
        onSelectThread: NOOP,
        onQuickNewThread: NOOP,
        onReorderWorkspaces: NOOP,
        onRequestRemoveWorkspace: NOOP,
        onRenameThread: NOOP_RENAME,
        onForkThread: NOOP_ASYNC,
        onTogglePinThread: NOOP_ASYNC,
        onArchiveThread: NOOP_ASYNC,
        onExportThread: NOOP,
        onRequestDeleteThread: NOOP,
      };

      const renderTree = (activeWorkspaceId: string, activeThreadId: string) =>
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            TooltipProvider,
            null,
            createElement(SidebarWorkspaceList, {
              ...sharedProps,
              activeWorkspaceId,
              activeThreadId,
            }),
          ),
        );

      root = createRoot(dom.container as unknown as HTMLElement);
      act(() => {
        root?.render(renderTree("ws-1", "t-1-1"));
      });

      const mountCounts = {
        groups: groupSpy.mock.calls.length,
        rows: rowSpy.mock.calls.length,
        closedMenuCallbacks: menuCallbacksSpy.mock.calls.length,
      };

      // Baseline (before optimization) on 4 workspaces x 5 threads (20 rows):
      // - Initial mount: 4 groups, 20 rows, 20 closed menu callback builds.
      // - 15s clock tick / focus: 4 groups, 20 rows, 20 closed menu callback builds.
      // - Cross-workspace thread switch: 4 groups, 20 rows, 20 closed menu callback builds.
      // After optimization:
      expect(mountCounts).toEqual({
        groups: workspaceCount,
        rows: totalThreads,
        closedMenuCallbacks: 0,
      });

      // Measure clock tick / focus event.
      groupSpy.mockClear();
      rowSpy.mockClear();
      menuCallbacksSpy.mockClear();
      formatTimeSpy.mockClear();

      await Bun.sleep(5);
      act(() => {
        dom.window.dispatchEvent({ type: "focus" });
      });

      expect({
        groups: groupSpy.mock.calls.length,
        rows: rowSpy.mock.calls.length,
        closedMenuCallbacks: menuCallbacksSpy.mock.calls.length,
        timestampLeaves: formatTimeSpy.mock.calls.length,
      }).toEqual({
        groups: 0,
        rows: 0,
        closedMenuCallbacks: 0,
        timestampLeaves: totalThreads,
      });

      // Measure cross-workspace thread switch (ws-1/t-1-1 -> ws-3/t-3-4).
      groupSpy.mockClear();
      rowSpy.mockClear();
      menuCallbacksSpy.mockClear();

      act(() => {
        root?.render(renderTree("ws-3", "t-3-4"));
      });

      expect({
        groups: groupSpy.mock.calls.length,
        rows: rowSpy.mock.calls.length,
        closedMenuCallbacks: menuCallbacksSpy.mock.calls.length,
      }).toEqual({
        groups: 2,
        rows: 2,
        closedMenuCallbacks: 0,
      });
    } finally {
      groupSpy.mockRestore();
      rowSpy.mockRestore();
      menuCallbacksSpy.mockRestore();
      formatTimeSpy.mockRestore();
    }
  });
});
