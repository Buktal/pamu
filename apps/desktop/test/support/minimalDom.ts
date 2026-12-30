/**
 * Lightweight, self-contained DOM shim for mounting React 19 component trees
 * (including TanStack Virtual and Streamdown) in Bun unit tests without external DOM packages.
 */

export interface MinimalDomMetrics {
  frozenRowQueryCalls: number;
  getBoundingClientRectCalls: number;
  reset(): void;
}

export interface MinimalDomResizeObserverEntry {
  target: MinimalElement;
  callback: ResizeObserverCallback;
}

export interface InstalledMinimalDom {
  document: MinimalDocument;
  window: Record<string, unknown>;
  metrics: MinimalDomMetrics;
  triggerResize(target: MinimalElement, width: number, height?: number): void;
  restore(): void;
}

// Minimal DOM Node supporting tree traversal, insertion, replacement, and textContent.
export class MinimalNode {
  nodeType: number;
  nodeName: string;
  parentNode: MinimalElement | null = null;
  childNodes: MinimalNode[] = [];
  ownerDocument: MinimalDocument;
  nodeValue: string | null = null;

  constructor(
    nodeType: number,
    nodeName: string,
    ownerDocument: MinimalDocument,
  ) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get parentElement(): MinimalElement | null {
    return this.parentNode;
  }
  get firstChild(): MinimalNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MinimalNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MinimalNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): MinimalNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this.nodeValue ?? "";
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this.nodeValue = String(value ?? "");
      return;
    }
    this.childNodes = [];
    if (value) {
      this.appendChild(this.ownerDocument.createTextNode(String(value)));
    }
  }
  appendChild<T extends MinimalNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this as unknown as MinimalElement;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MinimalNode>(child: T, ref: MinimalNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this as unknown as MinimalElement;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends MinimalNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  replaceChild<T extends MinimalNode>(newChild: MinimalNode, oldChild: T): T {
    if (newChild.parentNode) newChild.parentNode.removeChild(newChild);
    const idx = this.childNodes.indexOf(oldChild);
    newChild.parentNode = this as unknown as MinimalElement;
    if (idx !== -1) {
      this.childNodes[idx] = newChild;
      oldChild.parentNode = null;
    } else {
      this.childNodes.push(newChild);
    }
    return oldChild;
  }
  contains(other: MinimalNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  addEventListener() {}
  removeEventListener() {}
  dispatchEvent() {
    return true;
  }
}

// Minimal DOM Element with attribute lookup, geometry metrics, and selector queries.
export class MinimalElement extends MinimalNode {
  tagName: string;
  attributes = new Map<string, string>();
  style: Record<string, unknown> = {
    setProperty(name: string, value: string) {
      this[name] = value;
    },
    removeProperty(name: string) {
      delete this[name];
    },
  };
  scrollTop = 0;
  scrollLeft = 0;
  clientWidth = 960;
  clientHeight = 720;
  scrollHeight = 12000;
  offsetHeight = 180;
  offsetWidth = 896;

  constructor(
    tagName: string,
    ownerDocument: MinimalDocument,
    private readonly metrics: MinimalDomMetrics,
  ) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(value: string) {
    this.attributes.set("class", value);
  }
  get id(): string {
    return this.attributes.get("id") ?? "";
  }
  set id(value: string) {
    this.attributes.set("id", value);
  }
  get dataset(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of this.attributes) {
      if (key.startsWith("data-")) {
        const camel = key
          .slice(5)
          .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        out[camel] = value;
      }
    }
    return out;
  }
  get classList() {
    const read = () =>
      new Set(
        (this.attributes.get("class") ?? "").split(/\s+/).filter(Boolean),
      );
    const write = (set: Set<string>) =>
      this.attributes.set("class", [...set].join(" "));
    return {
      add: (...tokens: string[]) => {
        const set = read();
        for (const token of tokens) set.add(token);
        write(set);
      },
      remove: (...tokens: string[]) => {
        const set = read();
        for (const token of tokens) set.delete(token);
        write(set);
      },
      contains: (token: string) => read().has(token),
      toggle: (token: string, force?: boolean) => {
        const set = read();
        const next = force ?? !set.has(token);
        if (next) set.add(token);
        else set.delete(token);
        write(set);
        return next;
      },
    };
  }
  get children(): MinimalElement[] {
    return this.childNodes.filter(
      (node): node is MinimalElement => node.nodeType === 1,
    );
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  getBoundingClientRect() {
    this.metrics.getBoundingClientRectCalls += 1;
    const isRow = this.attributes.has("data-index");
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: this.clientWidth,
      bottom: isRow ? 180 : this.clientHeight,
      width: this.clientWidth,
      height: isRow ? 180 : this.clientHeight,
      toJSON() {
        return this;
      },
    };
  }
  querySelectorAll(selector: string): MinimalElement[] {
    if (selector === ":scope > [data-index]") {
      this.metrics.frozenRowQueryCalls += 1;
      return this.children.filter((child) => child.hasAttribute("data-index"));
    }
    const results: MinimalElement[] = [];
    const attrMatch = selector.match(
      /^\[([^=\]]+)(?:=["']?([^"'\]]+)["']?)?\]$/,
    );
    const walk = (node: MinimalElement) => {
      for (const child of node.children) {
        if (attrMatch) {
          const [, attr, expected] = attrMatch;
          if (expected !== undefined) {
            if (child.getAttribute(attr) === expected) results.push(child);
          } else if (child.hasAttribute(attr)) {
            results.push(child);
          }
        }
        walk(child);
      }
    };
    walk(this);
    return results;
  }
  querySelector(selector: string): MinimalElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  append(...nodes: Array<MinimalNode | string>) {
    for (const node of nodes) {
      if (typeof node === "string") {
        this.appendChild(this.ownerDocument.createTextNode(node));
      } else {
        this.appendChild(node);
      }
    }
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  scrollIntoView() {}
  focus() {}
  blur() {}
  cloneNode(deep = false): MinimalElement {
    const copy = new MinimalElement(
      this.tagName,
      this.ownerDocument,
      this.metrics,
    );
    for (const [key, value] of this.attributes) copy.attributes.set(key, value);
    if (deep) {
      for (const child of this.childNodes) {
        if (child instanceof MinimalElement) {
          copy.appendChild(child.cloneNode(true));
        } else {
          copy.appendChild(
            this.ownerDocument.createTextNode(child.nodeValue ?? ""),
          );
        }
      }
    }
    return copy;
  }
}

// Minimal DOM Document backing React 19 createRoot mounts in Bun tests.
export class MinimalDocument extends MinimalNode {
  documentElement: MinimalElement;
  head: MinimalElement;
  body: MinimalElement;
  defaultView: unknown = null;
  hidden = false;
  activeElement: MinimalElement | null = null;

  constructor(private readonly metrics: MinimalDomMetrics) {
    super(9, "#document", null as unknown as MinimalDocument);
    this.ownerDocument = this;
    this.documentElement = new MinimalElement("html", this, metrics);
    this.head = new MinimalElement("head", this, metrics);
    this.body = new MinimalElement("body", this, metrics);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string) {
    return new MinimalElement(tag, this, this.metrics);
  }
  createElementNS(_ns: string, tag: string) {
    return new MinimalElement(tag, this, this.metrics);
  }
  createTextNode(text: string) {
    const node = new MinimalNode(3, "#text", this);
    node.nodeValue = String(text);
    return node;
  }
  createComment(text: string) {
    const node = new MinimalNode(8, "#comment", this);
    node.nodeValue = String(text);
    return node;
  }
  querySelector(selector: string) {
    return this.documentElement.querySelector(selector);
  }
  querySelectorAll(selector: string) {
    return this.documentElement.querySelectorAll(selector);
  }
  getElementById(id: string) {
    return this.documentElement.querySelector(`[id="${id}"]`);
  }
}

const GLOBAL_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "HTMLIFrameElement",
  "Element",
  "Node",
  "Document",
  "navigator",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
  "ResizeObserver",
  "MutationObserver",
] as const;

// Installs a fresh minimal DOM environment onto globalThis and returns a restorer and ResizeObserver trigger.
export function installMinimalDom(): InstalledMinimalDom {
  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of GLOBAL_KEYS) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const metrics: MinimalDomMetrics = {
    frozenRowQueryCalls: 0,
    getBoundingClientRectCalls: 0,
    reset() {
      this.frozenRowQueryCalls = 0;
      this.getBoundingClientRectCalls = 0;
    },
  };

  const observers: MinimalDomResizeObserverEntry[] = [];
  class TrackingResizeObserver {
    private readonly callback: ResizeObserverCallback;
    private readonly targets = new Set<MinimalElement>();

    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
    }

    observe(target: Element) {
      const el = target as unknown as MinimalElement;
      if (this.targets.has(el)) return;
      this.targets.add(el);
      observers.push({ target: el, callback: this.callback });
    }

    unobserve(target: Element) {
      const el = target as unknown as MinimalElement;
      this.targets.delete(el);
      for (let i = observers.length - 1; i >= 0; i -= 1) {
        if (
          observers[i]?.target === el &&
          observers[i]?.callback === this.callback
        ) {
          observers.splice(i, 1);
        }
      }
    }

    disconnect() {
      for (const el of this.targets) {
        this.unobserve(el as unknown as Element);
      }
    }
  }

  class MinimalHTMLIFrameElement extends MinimalElement {}

  const document = new MinimalDocument(metrics);
  const win: Record<string, unknown> = {
    document,
    navigator: { userAgent: "bun-test", platform: "Linux" },
    location: { href: "http://localhost/", origin: "http://localhost" },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({
      matches: false,
      media: "",
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    getComputedStyle: () => ({
      getPropertyValue: () => "",
      fontSize: "14px",
    }),
    getSelection: () => null,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    HTMLElement: MinimalElement,
    HTMLIFrameElement: MinimalHTMLIFrameElement,
    Element: MinimalElement,
    Node: MinimalNode,
    Document: MinimalDocument,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  document.defaultView = win;

  const globalValues: Record<(typeof GLOBAL_KEYS)[number], unknown> = {
    window: win,
    document,
    HTMLElement: MinimalElement,
    HTMLIFrameElement: MinimalHTMLIFrameElement,
    Element: MinimalElement,
    Node: MinimalNode,
    Document: MinimalDocument,
    navigator: win.navigator,
    getComputedStyle: win.getComputedStyle,
    matchMedia: win.matchMedia,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: TrackingResizeObserver,
    MutationObserver: class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  };

  for (const key of GLOBAL_KEYS) {
    Object.defineProperty(globalThis, key, {
      value: globalValues[key],
      configurable: true,
      writable: true,
    });
  }

  return {
    document,
    window: win,
    metrics,
    triggerResize(target: MinimalElement, width: number, height?: number) {
      target.clientWidth = width;
      if (height !== undefined) target.clientHeight = height;
      const entry = {
        target: target as unknown as Element,
        contentRect: {
          width,
          height: height ?? target.clientHeight,
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: width,
          bottom: height ?? target.clientHeight,
          toJSON() {
            return this;
          },
        } as DOMRectReadOnly,
        borderBoxSize: [],
        contentBoxSize: [],
        devicePixelContentBoxSize: [],
      } as ResizeObserverEntry;
      for (const observer of [...observers]) {
        if (observer.target === target) {
          observer.callback([entry], {} as ResizeObserver);
        }
      }
    },
    restore() {
      for (const key of GLOBAL_KEYS) {
        const descriptor = savedDescriptors.get(key);
        if (descriptor) {
          Object.defineProperty(globalThis, key, descriptor);
        } else {
          delete (globalThis as Record<string, unknown>)[key];
        }
      }
    },
  };
}
