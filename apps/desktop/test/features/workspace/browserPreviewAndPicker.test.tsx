/**
 * Unit and SSR component tests covering browser preview URL heuristics, address normalization,
 * bounded LRU tab lifecycle, `sourceKind: "web"` quote serialization/deduplication/chips,
 * `BrowserToolbar` / `BrowserPreviewPane` states, and `MarkdownExternalLink` link routing.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { MAX_OPEN_BROWSER_TABS, type PickedWebElement } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { MarkdownExternalLink } from "@/components/markdown/MarkdownExternalLink";
import {
  SelectionQuotesStrip,
  SentSelectionQuotesList,
} from "@/features/threads/selection-quotes";
import { BrowserPreviewPane } from "@/features/workspace/browser";
import { BrowserToolbar } from "@/features/workspace/browser/BrowserToolbar";
import {
  buildWebElementSelectionQuote,
  formatBrowserTabTitle,
  isHtmlWorkspacePath,
  isLocalDevelopmentBrowserUrl,
  normalizeBrowserAddressInput,
  resolveExternalLinkOpenTarget,
} from "@/lib/browser-preview";
import {
  appendBoundedSelectionQuote,
  parsePromptSelectionQuotes,
  serializePromptWithQuotes,
} from "@/lib/selection-quotes";
import { useLayoutStore } from "@/state";

afterEach(() => {
  resetAppStateForTests();
});

const SAMPLE_ELEMENT: PickedWebElement = {
  pageUrl: "http://localhost:5173/dashboard",
  pageTitle: "Dashboard",
  selector: "main > button#save-btn",
  tagName: "button",
  elementId: "save-btn",
  classes: ["primary", "rounded"],
  role: "button",
  ariaLabel: "Save changes",
  textPreview: "Save changes",
  outerHtmlPreview:
    '<button id="save-btn" class="primary">Save changes</button>',
  attributes: { id: "save-btn", type: "submit" },
  rect: { x: 120, y: 240, width: 112, height: 32 },
  computedStyle: {
    color: "rgb(255, 255, 255)",
    backgroundColor: "rgb(47, 107, 200)",
    fontSize: "14px",
    fontFamily: "system-ui",
  },
};

describe("browserUrlModel", () => {
  test("classifies local development origins and routes external links cleanly", () => {
    expect(isLocalDevelopmentBrowserUrl("http://localhost:5173/")).toBe(true);
    expect(
      isLocalDevelopmentBrowserUrl("https://app.localhost:3000/home"),
    ).toBe(true);
    expect(isLocalDevelopmentBrowserUrl("http://127.0.0.1:8080/api")).toBe(
      true,
    );
    expect(isLocalDevelopmentBrowserUrl("http://[::1]:4173/")).toBe(true);
    expect(isLocalDevelopmentBrowserUrl("http://192.168.1.24:3000/")).toBe(
      true,
    );
    expect(isLocalDevelopmentBrowserUrl("http://172.20.0.5:8000/")).toBe(true);
    expect(isLocalDevelopmentBrowserUrl("http://dev.local/")).toBe(true);
    expect(isLocalDevelopmentBrowserUrl("http://site.test/")).toBe(true);

    expect(isLocalDevelopmentBrowserUrl("http://tauri.localhost/")).toBe(false);
    expect(isLocalDevelopmentBrowserUrl("https://example.com/docs")).toBe(
      false,
    );
    expect(isLocalDevelopmentBrowserUrl("file:///etc/passwd")).toBe(false);

    expect(resolveExternalLinkOpenTarget("http://localhost:3000/docs")).toBe(
      "browser-pane",
    );
    expect(resolveExternalLinkOpenTarget("https://example.com/docs")).toBe(
      "system-browser",
    );
  });

  test("normalizes address bar inputs and blocks unsafe schemes and tauri origins", () => {
    expect(normalizeBrowserAddressInput("about:blank")).toEqual({
      ok: true,
      url: "about:blank",
    });
    expect(normalizeBrowserAddressInput("localhost:5173/app")).toEqual({
      ok: true,
      url: "http://localhost:5173/app",
    });
    expect(normalizeBrowserAddressInput("::1")).toEqual({
      ok: true,
      url: "http://[::1]/",
    });
    expect(normalizeBrowserAddressInput("example.com/guide")).toEqual({
      ok: true,
      url: "https://example.com/guide",
    });
    expect(normalizeBrowserAddressInput("   ")).toEqual({
      ok: false,
      reason: "empty",
    });
    expect(normalizeBrowserAddressInput("javascript:alert(1)")).toEqual({
      ok: false,
      reason: "unsupported_protocol",
    });
    expect(normalizeBrowserAddressInput("file:///C:/test.html")).toEqual({
      ok: false,
      reason: "unsupported_protocol",
    });
    expect(
      normalizeBrowserAddressInput("http://tauri.localhost/index.html"),
    ).toEqual({
      ok: false,
      reason: "unsupported_protocol",
    });
  });

  test("detects HTML workspace paths and formats tab titles", () => {
    expect(isHtmlWorkspacePath("demo/index.html")).toBe(true);
    expect(isHtmlWorkspacePath("PREVIEW.HTM?v=1")).toBe(true);
    expect(isHtmlWorkspacePath("src/app.tsx")).toBe(false);
    expect(
      formatBrowserTabTitle({
        title: "Docs",
        url: "http://localhost:5173/docs",
        fallback: "New tab",
      }),
    ).toBe("Docs");
    expect(
      formatBrowserTabTitle({
        title: "  ",
        url: "http://localhost:5173/docs",
        fallback: "New tab",
      }),
    ).toBe("localhost:5173/docs");
    expect(
      formatBrowserTabTitle({
        title: null,
        url: "about:blank",
        fallback: "New tab",
      }),
    ).toBe("New tab");
  });
});

describe("browser tab store slice", () => {
  test("reuses matching URLs, enforces LRU cap, and survives thread pruning", () => {
    const store = useLayoutStore.getState();
    const t1 = store.openBrowserTab({ url: "http://localhost:5173/" });
    const t1Again = store.openBrowserTab({ url: "http://localhost:5173" });
    expect(t1Again).toBe(t1);
    expect(useLayoutStore.getState().browserTabs).toHaveLength(1);

    const t2 = store.openBrowserTab({ url: "http://localhost:5173/2" });
    const t3 = store.openBrowserTab({ url: "http://localhost:5173/3" });
    const t4 = store.openBrowserTab({ url: "http://localhost:5173/4" });
    expect(useLayoutStore.getState().browserTabs).toHaveLength(
      MAX_OPEN_BROWSER_TABS,
    );

    // Touch t1 so t2 becomes the oldest non-active tab and gets evicted next.
    store.setActiveSidePaneTabId(t1);
    const t5 = store.openBrowserTab({ url: "http://localhost:5173/5" });
    const remainingIds = useLayoutStore
      .getState()
      .browserTabs.map((tab) => tab.tabId);
    expect(remainingIds).toHaveLength(MAX_OPEN_BROWSER_TABS);
    expect(remainingIds).not.toContain(t2);
    expect(remainingIds).toContain(t1);
    expect(remainingIds).toContain(t3);
    expect(remainingIds).toContain(t4);
    expect(remainingIds).toContain(t5);

    store.updateBrowserTabState(t5, { title: "Five", isLoading: true });
    expect(
      useLayoutStore.getState().browserTabs.find((tab) => tab.tabId === t5)
        ?.title,
    ).toBe("Five");

    // Thread switches must keep workspace browser tabs open and active.
    store.pruneSubagentTabsForThread("other-thread");
    expect(useLayoutStore.getState().activeSidePaneTabId).toBe(t5);
    expect(useLayoutStore.getState().browserTabs).toHaveLength(
      MAX_OPEN_BROWSER_TABS,
    );

    store.closeBrowserTab(t5);
    expect(
      useLayoutStore.getState().browserTabs.map((tab) => tab.tabId),
    ).not.toContain(t5);
  });
});

describe("web element selection quotes", () => {
  test("round-trips through prompt serialization and deduplicates in place", () => {
    const payload = buildWebElementSelectionQuote(SAMPLE_ELEMENT);
    const first = appendBoundedSelectionQuote([], { ...payload, id: "q-1" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const updatedPayload = buildWebElementSelectionQuote({
      ...SAMPLE_ELEMENT,
      textPreview: "Save draft",
    });
    const refreshed = appendBoundedSelectionQuote(first.quotes, {
      ...updatedPayload,
      id: "q-2",
    });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.duplicate).toBe(true);
    expect(refreshed.quotes).toHaveLength(1);
    expect(refreshed.quotes[0]?.id).toBe("q-1");
    expect(refreshed.quotes[0]?.text).toContain("Save draft");

    const serialized = serializePromptWithQuotes(
      "Fix this button",
      refreshed.quotes,
    );
    const parsed = parsePromptSelectionQuotes(serialized);
    expect(parsed.visiblePrompt).toBe("Fix this button");
    expect(parsed.quotes).toHaveLength(1);
    expect(parsed.quotes[0]?.sourceKind).toBe("web");
    expect(parsed.quotes[0]?.webElement?.selector).toBe(
      "main > button#save-btn",
    );

    const pendingMarkup = renderToStaticMarkup(
      <SelectionQuotesStrip quotes={refreshed.quotes} onRemove={() => {}} />,
    );
    expect(pendingMarkup).toContain("selection-quotes-strip");
    expect(pendingMarkup).toContain("button#save-btn");

    const sentMarkup = renderToStaticMarkup(
      <SentSelectionQuotesList quotes={parsed.quotes} />,
    );
    expect(sentMarkup).toContain("sent-selection-quotes");
    expect(sentMarkup).toContain("button#save-btn");
  });
});

describe("browser UI and Markdown external link routing SSR", () => {
  test("renders BrowserPreviewPane empty state and BrowserToolbar picker toggle", () => {
    const tabId = useLayoutStore.getState().openBrowserTab({
      url: "about:blank",
      title: "New tab",
    });
    const tab = useLayoutStore
      .getState()
      .browserTabs.find((entry) => entry.tabId === tabId);
    expect(tab).toBeDefined();
    if (!tab) return;

    const paneHtml = renderToStaticMarkup(<BrowserPreviewPane tab={tab} />);
    expect(paneHtml).toContain("browser-preview-pane");
    expect(paneHtml).toContain("browser-preview-empty");
    expect(paneHtml).toContain("browser-address-input");

    const toolbarHtml = renderToStaticMarkup(
      <BrowserToolbar
        addressDraft="http://localhost:5173/"
        canInteractWithPage
        isLoading={false}
        isPickingElement
        onAddressChange={() => {}}
        onSubmitAddress={() => {}}
        onResetAddress={() => {}}
        onGoBack={() => {}}
        onGoForward={() => {}}
        onReload={() => {}}
        onTogglePicker={() => {}}
        onOpenExternal={() => {}}
      />,
    );
    expect(toolbarHtml).toContain('aria-pressed="true"');
  });

  test("marks localhost links for built-in browser and public URLs for system browser", () => {
    const localHtml = renderToStaticMarkup(
      <MarkdownExternalLink href="http://localhost:5173/demo">
        Local preview
      </MarkdownExternalLink>,
    );
    expect(localHtml).toContain('data-link-open-target="browser-pane"');

    const publicHtml = renderToStaticMarkup(
      <MarkdownExternalLink href="https://example.com/docs">
        Docs
      </MarkdownExternalLink>,
    );
    expect(publicHtml).toContain('data-link-open-target="system-browser"');

    const bundleHtml = renderToStaticMarkup(
      <MarkdownExternalLink href="http://tauri.localhost/internal">
        Internal
      </MarkdownExternalLink>,
    );
    expect(bundleHtml).toContain('data-link-open-target="system-browser"');
  });
});
