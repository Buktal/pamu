/**
 * Unit and SSR component tests covering browser preview URL heuristics, address normalization,
 * bounded LRU tab lifecycle, `sourceKind: "web"` quote serialization/deduplication/chips,
 * `BrowserToolbar` / `BrowserPreviewPane` states, and `MarkdownExternalLink` link routing.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { MAX_OPEN_BROWSER_TABS, type PickedWebElement } from "@pamu/contracts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { installFakeTauriBridge } from "#test/support/fakeTauriBridge";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import {
  createEventChannel,
  installTestTransports,
} from "#test/support/transportHarness";
import { resolveToastDescription } from "@/components/AppToaster";
import { MarkdownExternalLink } from "@/components/markdown/MarkdownExternalLink";
import {
  SelectionQuotesStrip,
  SentSelectionQuotesList,
} from "@/features/threads/selection-quotes";
import { BrowserPreviewPane } from "@/features/workspace/browser";
import { BrowserToolbar } from "@/features/workspace/browser/BrowserToolbar";
import {
  buildBrowserMoreMenuItems,
  computeBrowserMoreMenuAnchor,
  dispatchBrowserMoreMenuAction,
} from "@/features/workspace/browser/browserMoreMenu";
import {
  clipViewportRectToContainer,
  createBrowserBoundsPump,
  doesFloatingOverlayOccludeRect,
  getCommittedBrowserNavSeq,
  HIDDEN_BROWSER_BOUNDS,
  isBrowserTabNavInFlight,
  measureClippedViewportBounds,
  type OverlayRectNode,
  subscribeBrowserWindowVisibilitySync,
} from "@/features/workspace/browser/browserViewportSync";
import { useBrowserPaneController } from "@/features/workspace/browser/useBrowserPaneController";
import { handleBrowserHostEvent } from "@/features/workspace/browser/useBrowserTabsLifecycle";
import { tryParseQuickUrl } from "@/features/workspace/pane/SidePaneNewTabLauncher";
import i18n from "@/i18n";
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
import { useDialogStore, useLayoutStore } from "@/state";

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
    store.pruneDynamicTabsForThread("other-thread");
    expect(useLayoutStore.getState().activeSidePaneTabId).toBe(t5);
    expect(useLayoutStore.getState().browserTabs).toHaveLength(
      MAX_OPEN_BROWSER_TABS,
    );

    store.closeBrowserTab(t5);
    expect(
      useLayoutStore.getState().browserTabs.map((tab) => tab.tabId),
    ).not.toContain(t5);

    const htmlTab = store.openBrowserTab({
      url: "http://127.0.0.1:4173/demo.html",
      title: "demo.html",
      sourceFile: {
        workspaceId: "ws-1",
        worktreePath: null,
        relativePath: "demo.html",
      },
    });
    expect(
      useLayoutStore.getState().browserTabs.find((tab) => tab.tabId === htmlTab)
        ?.sourceFile?.relativePath,
    ).toBe("demo.html");
    store.updateBrowserTabState(htmlTab, {
      url: "https://example.com/",
      sourceFile: null,
    });
    expect(
      useLayoutStore.getState().browserTabs.find((tab) => tab.tabId === htmlTab)
        ?.sourceFile,
    ).toBeNull();
  });

  test("records non-blank LRU-evicted browser tab into recentClosedTabs with a toast and skips blank tabs", async () => {
    const capture = createToastCapture();
    try {
      const store = useLayoutStore.getState();
      const t1 = store.openBrowserTab({
        url: "http://localhost:5173/docs",
        title: "Docs",
      });
      const t2 = store.openBrowserTab({
        url: "http://localhost:5173/dashboard",
        title: "Dashboard",
      });
      store.openBrowserTab({ url: "http://localhost:5173/api", title: "API" });
      store.openBrowserTab({
        url: "http://localhost:5173/logs",
        title: "Logs",
      });
      // Focus t1 so t2 ("Dashboard") becomes the LRU eviction victim on the 5th tab.
      store.setActiveSidePaneTabId(t1);
      expect(capture.toasts).toHaveLength(0);

      store.openBrowserTab({
        url: "http://localhost:5173/fifth",
        title: "Fifth",
      });

      const recent = useLayoutStore.getState().recentClosedTabs;
      expect(recent).toHaveLength(1);
      expect(recent[0]).toMatchObject({
        tabId: t2,
        kind: "browser",
        title: "Dashboard",
        payload: {
          kind: "browser",
          url: "http://localhost:5173/dashboard",
          title: "Dashboard",
        },
      });
      expect(capture.toasts).toHaveLength(1);
      const evictedToast = capture.toasts[0];
      expect(evictedToast?.data?.tone).toBe("info");
      expect(evictedToast?.data?.infoKey).toBe(
        "browserPreview.tabEvictedNotice",
      );
      await i18n.changeLanguage("en-US");
      const renderedEn = resolveToastDescription(
        evictedToast?.description,
        {
          tone: "info",
          infoKey: "browserPreview.tabEvictedNotice",
          infoParams: evictedToast?.data?.infoParams,
        },
        (key, options) => (options ? i18n.t(key, options) : i18n.t(key)),
      );
      expect(String(renderedEn)).toContain("Dashboard");

      // Reopening from recentClosedTabs restores the evicted browser tab cleanly.
      const reopened = useLayoutStore
        .getState()
        .reopenClosedSidePaneTab(recent[0].closedId);
      expect(reopened).toBe("reopened");
      expect(
        useLayoutStore
          .getState()
          .browserTabs.some(
            (tab) => tab.url === "http://localhost:5173/dashboard",
          ),
      ).toBe(true);

      // Evicting a blank `about:blank` tab must NOT pollute recentClosedTabs.
      capture.dispose();
      resetAppStateForTests();
      const blankCapture = createToastCapture();
      try {
        const blankStore = useLayoutStore.getState();
        blankStore.openBrowserTab({ url: "about:blank" });
        blankStore.openBrowserTab({ url: "http://localhost:5173/a" });
        blankStore.openBrowserTab({ url: "http://localhost:5173/b" });
        blankStore.openBrowserTab({ url: "http://localhost:5173/c" });
        blankStore.openBrowserTab({ url: "http://localhost:5173/d" });
        expect(useLayoutStore.getState().recentClosedTabs).toHaveLength(0);
        expect(blankCapture.toasts).toHaveLength(1);
        expect(blankCapture.toasts[0]?.data?.infoKey).toBe(
          "browserPreview.tabLimitEvictedNotice",
        );
      } finally {
        blankCapture.dispose();
      }
    } finally {
      capture.dispose();
    }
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
    expect(toolbarHtml).toContain('data-testid="browser-more-actions"');
    expect(toolbarHtml).toContain('data-menu-mode="dom"');

    const fakeBridge = installFakeTauriBridge();
    try {
      const nativeToolbarHtml = renderToStaticMarkup(
        <BrowserToolbar
          addressDraft="http://localhost:5173/"
          canInteractWithPage
          isLoading={false}
          isPickingElement={false}
          onAddressChange={() => {}}
          onSubmitAddress={() => {}}
          onResetAddress={() => {}}
          onGoBack={() => {}}
          onGoForward={() => {}}
          onReload={() => {}}
          onTogglePicker={() => {}}
          onOpenExternal={() => {}}
          onOpenNativeMoreMenu={() => {}}
        />,
      );
      expect(nativeToolbarHtml).toContain('data-menu-mode="native"');
      expect(nativeToolbarHtml).toContain('aria-haspopup="menu"');
      expect(useDialogStore.getState().activeFloatingOverlays.size).toBe(0);
    } finally {
      fakeBridge.restore();
    }
  });

  test("builds localized platform-aware more-menu items, scales anchors, and dispatches actions", () => {
    const tZh = i18n.getFixedT("zh-CN");
    const tEn = i18n.getFixedT("en-US");

    const macLocalZh = buildBrowserMoreMenuItems({
      canInteractWithPage: true,
      hasViewSource: true,
      hasRevealFile: true,
      platform: "macos",
      t: tZh,
    });
    expect(macLocalZh).toEqual([
      {
        action: "view_source",
        label: "查看源码",
        enabled: true,
        separatorBefore: false,
      },
      {
        action: "open_external",
        label: "在默认浏览器打开",
        enabled: true,
        separatorBefore: false,
      },
      {
        action: "reveal_file",
        label: "在访达中显示",
        enabled: true,
        separatorBefore: true,
      },
    ]);

    const winLocalZh = buildBrowserMoreMenuItems({
      canInteractWithPage: true,
      hasViewSource: true,
      hasRevealFile: true,
      platform: "windows",
      t: tZh,
    });
    expect(winLocalZh[2]?.label).toBe("在文件资源管理器中显示");

    const linuxLocalZh = buildBrowserMoreMenuItems({
      canInteractWithPage: true,
      hasViewSource: true,
      hasRevealFile: true,
      platform: "linux",
      t: tZh,
    });
    expect(linuxLocalZh[2]?.label).toBe("在文件管理器中显示");

    const webOnlyEn = buildBrowserMoreMenuItems({
      canInteractWithPage: true,
      hasViewSource: false,
      hasRevealFile: false,
      platform: "linux",
      t: tEn,
    });
    expect(webOnlyEn).toEqual([
      {
        action: "open_external",
        label: "Open in default browser",
        enabled: true,
        separatorBefore: false,
      },
    ]);

    const linuxLocalEn = buildBrowserMoreMenuItems({
      canInteractWithPage: false,
      hasViewSource: true,
      hasRevealFile: true,
      platform: "linux",
      t: tEn,
    });
    expect(linuxLocalEn).toEqual([
      {
        action: "view_source",
        label: "View source",
        enabled: true,
        separatorBefore: false,
      },
      {
        action: "open_external",
        label: "Open in default browser",
        enabled: false,
        separatorBefore: false,
      },
      {
        action: "reveal_file",
        label: "Reveal in File Manager",
        enabled: true,
        separatorBefore: true,
      },
    ]);

    expect(computeBrowserMoreMenuAnchor({ left: 800, bottom: 84 }, 1)).toEqual({
      x: 800,
      y: 88,
    });
    expect(
      computeBrowserMoreMenuAnchor({ left: 800, bottom: 84 }, 1.25),
    ).toEqual({
      x: 1000,
      y: 110,
    });

    const called: string[] = [];
    const handlers = {
      onViewSource: () => called.push("view_source"),
      onOpenExternal: () => called.push("open_external"),
      onRevealFile: () => called.push("reveal_file"),
    };
    dispatchBrowserMoreMenuAction("view_source", handlers);
    dispatchBrowserMoreMenuAction("open_external", handlers);
    dispatchBrowserMoreMenuAction("reveal_file", handlers);
    expect(called).toEqual(["view_source", "open_external", "reveal_file"]);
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

function fakeRectElement(rect: {
  left: number;
  top: number;
  right: number;
  bottom: number;
}): HTMLElement {
  return {
    getBoundingClientRect: () => ({
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.right - rect.left,
      height: rect.bottom - rect.top,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }),
  } as HTMLElement;
}

describe("browser viewport geometry, overlay occlusion, and bounds pump", () => {
  test("occludes native browser viewport only when floating overlays intersect or are unmeasured", () => {
    const viewport = { left: 700, top: 88, right: 1200, bottom: 780 };
    const leftPopover = fakeRectElement({
      left: 160,
      top: 320,
      right: 480,
      bottom: 690,
    });
    const rightMenu = fakeRectElement({
      left: 699,
      top: 120,
      right: 880,
      bottom: 240,
    });
    const zeroRect = fakeRectElement({
      left: 720,
      top: 120,
      right: 720,
      bottom: 120,
    });

    expect(
      doesFloatingOverlayOccludeRect(new Map([["p", leftPopover]]), viewport),
    ).toBe(false);
    expect(
      doesFloatingOverlayOccludeRect(new Map([["z", zeroRect]]), viewport),
    ).toBe(false);
    expect(
      doesFloatingOverlayOccludeRect(new Map([["m", rightMenu]]), viewport),
    ).toBe(true);
    expect(
      doesFloatingOverlayOccludeRect(new Map([["u", null]]), viewport),
    ).toBe(true);

    const dialogStore = useDialogStore.getState();
    dialogStore.enterFloatingOverlay("pop:1", leftPopover);
    expect(useDialogStore.getState().activeFloatingOverlays.get("pop:1")).toBe(
      leftPopover,
    );
    dialogStore.leaveFloatingOverlay("pop:1");
    expect(useDialogStore.getState().activeFloatingOverlays.size).toBe(0);
  });

  test("clips viewport rects to side-pane container and window bounds", () => {
    const clipped = clipViewportRectToContainer(
      { left: 680, top: 88, right: 1320, bottom: 820 },
      { left: 700, top: 48, right: 1180, bottom: 790 },
      { left: 0, top: 0, right: 1200, bottom: 800 },
    );
    expect(clipped).toEqual({ left: 700, top: 88, right: 1180, bottom: 790 });

    const collapsed = clipViewportRectToContainer(
      { left: 100, top: 100, right: 300, bottom: 300 },
      { left: 500, top: 0, right: 800, bottom: 600 },
      { left: 0, top: 0, right: 1200, bottom: 800 },
    );
    expect(collapsed).toBeNull();
  });

  test("coalesces concurrent bounds updates with single-flight latest-wins re-measurement", async () => {
    let liveRect = { x: 700, y: 88, width: 480, height: 680, visible: true };
    const sent: (typeof liveRect)[] = [];
    const resolvers: Array<() => void> = [];

    const pump = createBrowserBoundsPump({
      measure: () => liveRect,
      send: (bounds) => {
        sent.push(bounds);
        return new Promise<boolean>((resolve) => {
          resolvers.push(() => resolve(true));
        });
      },
    });

    // Dispatches immediately while idle and deduplicates equal measurements.
    pump.syncNow();
    pump.syncNow();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.x).toBe(700);

    // Multiple changes arriving while in flight collapse into one fresh measurement on drain.
    liveRect = { x: 660, y: 88, width: 520, height: 680, visible: true };
    pump.syncNow();
    liveRect = { x: 620, y: 88, width: 560, height: 680, visible: true };
    pump.syncNow();
    expect(sent).toHaveLength(1);

    resolvers.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.x).toBe(620);

    resolvers.shift()?.();
    await Promise.resolve();
    await Promise.resolve();

    // Hides cleanly when requested.
    pump.hideNow();
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual(HIDDEN_BROWSER_BOUNDS);
    resolvers.shift()?.();
    await Promise.resolve();
    await Promise.resolve();

    // Restoring to the same visible bounds via forceSyncNow bypasses stale lastSent deduplication.
    pump.syncNow();
    expect(sent).toHaveLength(4);
    expect(sent[3]).toEqual(liveRect);
    resolvers.shift()?.();
    await Promise.resolve();
    await Promise.resolve();

    // Normal syncNow deduplicates identical bounds, while forceSyncNow dispatches fresh bounds.
    pump.syncNow();
    expect(sent).toHaveLength(4);
    pump.forceSyncNow();
    expect(sent).toHaveLength(5);
    expect(sent[4]).toEqual(liveRect);
    resolvers.shift()?.();
    pump.dispose();
  });

  test("hides bounds while document is hidden and force-resyncs on visibilitychange and focus restore", () => {
    const originalDocument = globalThis.document;
    const originalWindow = globalThis.window;
    const originalRaf = globalThis.requestAnimationFrame;
    const originalCancelRaf = globalThis.cancelAnimationFrame;

    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const rafCallbacks = new Map<number, () => void>();
    let rafSeq = 0;
    let hidden = false;

    const fakeDoc = {
      get hidden() {
        return hidden;
      },
      addEventListener(type: string, fn: () => void) {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
      },
      removeEventListener(type: string, fn: () => void) {
        docListeners.get(type)?.delete(fn);
      },
    };
    const fakeWin = {
      innerWidth: 1200,
      innerHeight: 800,
      addEventListener(type: string, fn: () => void) {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener(type: string, fn: () => void) {
        winListeners.get(type)?.delete(fn);
      },
    };

    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: fakeDoc,
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: fakeWin,
    });
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      writable: true,
      value: (cb: () => void) => {
        rafSeq += 1;
        rafCallbacks.set(rafSeq, cb);
        return rafSeq;
      },
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      configurable: true,
      writable: true,
      value: (id: number) => {
        rafCallbacks.delete(id);
      },
    });

    try {
      const fakeViewport = {
        getBoundingClientRect: () => ({
          left: 700,
          top: 88,
          right: 1180,
          bottom: 760,
          width: 480,
          height: 672,
          x: 700,
          y: 88,
          toJSON: () => ({}),
        }),
        closest: () => null,
      } as unknown as HTMLDivElement;

      expect(measureClippedViewportBounds(fakeViewport, true, 1)).toEqual({
        x: 700,
        y: 88,
        width: 480,
        height: 672,
        visible: true,
      });

      hidden = true;
      expect(measureClippedViewportBounds(fakeViewport, true, 1)).toEqual(
        HIDDEN_BROWSER_BOUNDS,
      );

      hidden = false;
      const calls: string[] = [];
      const unsubscribe = subscribeBrowserWindowVisibilitySync({
        syncNow: () => calls.push("sync"),
        forceSyncNow: () => calls.push("forceSync"),
        hideNow: () => calls.push("hide"),
      });

      // Minimize sets document.hidden -> hides child WebView.
      hidden = true;
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      expect(calls).toEqual(["hide"]);

      // Window focus while still hidden is ignored.
      for (const fn of winListeners.get("focus") ?? []) fn();
      expect(calls).toEqual(["hide"]);

      // Restore clears document.hidden -> forceSyncNow immediately plus follow-up animation frame sync.
      hidden = false;
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      expect(calls).toEqual(["hide", "forceSync"]);
      for (const cb of [...rafCallbacks.values()]) cb();
      rafCallbacks.clear();
      expect(calls).toEqual(["hide", "forceSync", "sync"]);

      // Subsequent window focus triggers a sync check.
      for (const fn of winListeners.get("focus") ?? []) fn();
      expect(calls).toEqual(["hide", "forceSync", "sync", "sync"]);

      unsubscribe();
      expect(docListeners.get("visibilitychange")?.size ?? 0).toBe(0);
      expect(winListeners.get("focus")?.size ?? 0).toBe(0);
    } finally {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: originalDocument,
      });
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: originalWindow,
      });
      Object.defineProperty(globalThis, "requestAnimationFrame", {
        configurable: true,
        writable: true,
        value: originalRaf,
      });
      Object.defineProperty(globalThis, "cancelAnimationFrame", {
        configurable: true,
        writable: true,
        value: originalCancelRaf,
      });
    }
  });

  test("detects occlusion from cascading submenu dialogs inside a non-overlapping popup", () => {
    const viewport = { left: 700, top: 88, right: 1200, bottom: 760 };
    const submenu: OverlayRectNode = {
      getBoundingClientRect: () => ({
        left: 650,
        top: 260,
        right: 880,
        bottom: 520,
        width: 230,
        height: 260,
      }),
    };
    const farSubmenu: OverlayRectNode = {
      getBoundingClientRect: () => ({
        left: 300,
        top: 260,
        right: 520,
        bottom: 520,
        width: 220,
        height: 260,
      }),
    };
    const makePopup = (nested: OverlayRectNode): OverlayRectNode => ({
      getBoundingClientRect: () => ({
        left: 200,
        top: 200,
        right: 600,
        bottom: 600,
        width: 400,
        height: 400,
      }),
      querySelectorAll: () => [nested],
    });

    expect(
      doesFloatingOverlayOccludeRect(
        new Map([["picker", makePopup(submenu)]]),
        viewport,
      ),
    ).toBe(true);
    expect(
      doesFloatingOverlayOccludeRect(
        new Map([["picker", makePopup(farSubmenu)]]),
        viewport,
      ),
    ).toBe(false);
  });
});

describe("tryParseQuickUrl", () => {
  test("rejects workspace filenames and accepts explicit URLs, loopback, ports, and known TLDs", () => {
    for (const filename of [
      "package.json",
      "App.tsx",
      "README.md",
      "index.html",
      "main.rs",
      "Cargo.toml",
      "report.pdf",
      "styles.css",
      "notes.txt",
      "data.xlsx",
    ]) {
      expect(tryParseQuickUrl(filename)).toBeNull();
    }

    expect(tryParseQuickUrl("http://localhost:5173/app")).toBe(
      "http://localhost:5173/app",
    );
    expect(tryParseQuickUrl("https://example.com/docs")).toBe(
      "https://example.com/docs",
    );
    expect(tryParseQuickUrl("localhost:5173")).toBe("http://localhost:5173/");
    expect(tryParseQuickUrl("127.0.0.1:8080/api")).toBe(
      "http://127.0.0.1:8080/api",
    );
    expect(tryParseQuickUrl("example.com")).toBe("https://example.com/");
    expect(tryParseQuickUrl("docs.example.dev/guide")).toBe(
      "https://docs.example.dev/guide",
    );
    expect(tryParseQuickUrl("my-host:3000")).toBe("http://my-host:3000/");
  });
});

function createBrowserHookHost(): HTMLElement {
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

function BrowserControllerHarness({
  activeTab,
  viewport,
  onController,
}: {
  activeTab: import("@/state").BrowserSidePaneTab;
  viewport: HTMLDivElement;
  onController?: (ctrl: ReturnType<typeof useBrowserPaneController>) => void;
}) {
  const ctrl = useBrowserPaneController(activeTab);
  ctrl.viewportRef.current = viewport;
  onController?.(ctrl);
  return null;
}

describe("browser keep-alive, LRU eviction rebuild, and validated new-window routing", () => {
  test("preserves live pages across tab/side-pane remounts and rebuilds evicted tabs via event or sync_bounds=false", async () => {
    const navigatedCalls: Array<{ tabId: string; url: string }> = [];
    const boundsCalls: Array<{ tabId: string; visible: boolean }> = [];
    let hostTabAlive = true;
    const events =
      createEventChannel<
        Parameters<
          Parameters<
            typeof import("@/agent/shell").subscribeBrowserPreviewEvents
          >[0]
        >[0]
      >();

    installTestTransports({
      shell: {
        navigateBrowserPreview: async ({ tabId, url }) => {
          navigatedCalls.push({ tabId, url });
          hostTabAlive = true;
          return url;
        },
        syncBrowserPreviewBounds: async ({ tabId, bounds }) => {
          boundsCalls.push({ tabId, visible: bounds.visible });
          return hostTabAlive;
        },
        cancelBrowserElementPicker: async () => {},
        subscribeBrowserPreviewEvents: events.subscribe,
      },
    });

    const tabId = useLayoutStore.getState().openBrowserTab({
      url: "http://localhost:5173/dashboard",
      title: "Dashboard",
    });
    const tab = useLayoutStore
      .getState()
      .browserTabs.find((item) => item.tabId === tabId);
    expect(tab).toBeDefined();
    if (!tab) return;

    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;
    const originalRaf = globalThis.requestAnimationFrame;
    const originalCancelRaf = globalThis.cancelAnimationFrame;
    const prevAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;

    Object.defineProperty(globalThis, "document", {
      value: {
        hidden: false,
        activeElement: null,
        documentElement: null,
        querySelector: () => null,
        addEventListener() {},
        removeEventListener() {},
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        event: undefined,
        innerWidth: 1200,
        innerHeight: 800,
        document: globalThis.document,
        HTMLIFrameElement: class FakeIFrame {},
        addEventListener() {},
        removeEventListener() {},
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      value: () => 1,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      value: () => {},
      configurable: true,
      writable: true,
    });
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;

    const fakeViewport = {
      getBoundingClientRect: () => ({
        left: 700,
        top: 88,
        right: 1180,
        bottom: 760,
        width: 480,
        height: 672,
        x: 700,
        y: 88,
        toJSON: () => ({}),
      }),
      closest: () => null,
    } as unknown as HTMLDivElement;

    const root = createRoot(createBrowserHookHost());
    try {
      // Initial mount navigates once.
      await act(async () => {
        root.render(
          createElement(BrowserControllerHarness, {
            activeTab: tab,
            viewport: fakeViewport,
          }),
        );
      });
      expect(navigatedCalls).toEqual([
        { tabId, url: "http://localhost:5173/dashboard" },
      ]);

      // Unmount (tab switch / side-pane close) hides native WebView without discarding keep-alive.
      await act(async () => {
        root.render(null);
      });
      expect(boundsCalls[boundsCalls.length - 1]).toEqual({
        tabId,
        visible: false,
      });

      // Remount while host still retains the tab must NOT reload the page.
      await act(async () => {
        root.render(
          createElement(BrowserControllerHarness, {
            activeTab: tab,
            viewport: fakeViewport,
          }),
        );
      });
      expect(navigatedCalls).toHaveLength(1);

      // Unmount, simulate silent LRU eviction on host (sync_bounds returns false on remount) -> auto-rebuilds!
      await act(async () => {
        root.render(null);
      });
      hostTabAlive = false;
      await act(async () => {
        root.render(
          createElement(BrowserControllerHarness, {
            activeTab: tab,
            viewport: fakeViewport,
          }),
        );
      });
      expect(navigatedCalls).toHaveLength(2);
      expect(navigatedCalls[1]).toEqual({
        tabId,
        url: "http://localhost:5173/dashboard",
      });

      // Host eviction push event while hidden also clears keep-alive so next mount rebuilds immediately.
      await act(async () => {
        root.render(null);
      });
      handleBrowserHostEvent(
        { type: "evicted", tabId },
        null,
        i18n.getFixedT("en-US"),
      );
      await act(async () => {
        root.render(
          createElement(BrowserControllerHarness, {
            activeTab: tab,
            viewport: fakeViewport,
          }),
        );
      });
      expect(navigatedCalls).toHaveLength(3);
    } finally {
      await act(async () => {
        root.unmount();
      });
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
      Object.defineProperty(globalThis, "requestAnimationFrame", {
        value: originalRaf,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "cancelAnimationFrame", {
        value: originalCancelRaf,
        configurable: true,
        writable: true,
      });
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = prevAct;
    }
  });

  test("guards stale concurrent navigation settlement by seq and defers eviction recreation while hidden", async () => {
    const deferredNavs: Array<{
      url: string;
      resolve: (url: string) => void;
      reject: (error: Error) => void;
    }> = [];
    const events =
      createEventChannel<
        Parameters<
          Parameters<
            typeof import("@/agent/shell").subscribeBrowserPreviewEvents
          >[0]
        >[0]
      >();

    installTestTransports({
      shell: {
        navigateBrowserPreview: ({ url }) =>
          new Promise<string>((resolve, reject) => {
            deferredNavs.push({ url, resolve, reject });
          }),
        syncBrowserPreviewBounds: async () => true,
        cancelBrowserElementPicker: async () => {},
        subscribeBrowserPreviewEvents: events.subscribe,
      },
    });

    const tabId = useLayoutStore.getState().openBrowserTab({
      url: "http://localhost:5173/first",
      title: "First",
    });
    const readTab = () => {
      const found = useLayoutStore
        .getState()
        .browserTabs.find((item) => item.tabId === tabId);
      if (!found) throw new Error("Expected browser tab");
      return found;
    };

    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;
    const originalRaf = globalThis.requestAnimationFrame;
    const originalCancelRaf = globalThis.cancelAnimationFrame;
    const prevAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;

    Object.defineProperty(globalThis, "document", {
      value: {
        hidden: false,
        activeElement: null,
        documentElement: null,
        querySelector: () => null,
        addEventListener() {},
        removeEventListener() {},
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        event: undefined,
        innerWidth: 1200,
        innerHeight: 800,
        document: globalThis.document,
        HTMLIFrameElement: class FakeIFrame {},
        addEventListener() {},
        removeEventListener() {},
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      value: () => 1,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      value: () => {},
      configurable: true,
      writable: true,
    });
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;

    const fakeViewport = {
      getBoundingClientRect: () => ({
        left: 700,
        top: 88,
        right: 1180,
        bottom: 760,
        width: 480,
        height: 672,
        x: 700,
        y: 88,
        toJSON: () => ({}),
      }),
      closest: () => null,
    } as unknown as HTMLDivElement;

    const latestCtrlRef: {
      current: ReturnType<typeof useBrowserPaneController> | null;
    } = { current: null };
    const root = createRoot(createBrowserHookHost());
    try {
      // 1. Start Nav1, then supersede with Nav2 before Nav1 settles.
      const tab1 = readTab();
      await act(async () => {
        root.render(
          createElement(BrowserControllerHarness, {
            activeTab: tab1,
            viewport: fakeViewport,
            onController: (ctrl) => {
              latestCtrlRef.current = ctrl;
            },
          }),
        );
      });
      expect(deferredNavs).toHaveLength(1);
      expect(isBrowserTabNavInFlight(tabId)).toBe(true);

      const seq2 = tab1.navigationSeq + 1;
      useLayoutStore.getState().updateBrowserTabState(tabId, {
        url: "http://localhost:5173/second",
        navigationSeq: seq2,
      });
      const tab2 = readTab();
      await act(async () => {
        root.render(
          createElement(BrowserControllerHarness, {
            activeTab: tab2,
            viewport: fakeViewport,
            onController: (ctrl) => {
              latestCtrlRef.current = ctrl;
            },
          }),
        );
      });
      expect(deferredNavs).toHaveLength(2);
      expect(getCommittedBrowserNavSeq(tabId)).toBe(seq2);

      // Older Nav1 rejecting must NOT clear Nav2's committed seq, in-flight flag, or set errorMessage.
      await act(async () => {
        deferredNavs[0]?.reject(new Error("stale nav aborted"));
      });
      expect(getCommittedBrowserNavSeq(tabId)).toBe(seq2);
      expect(isBrowserTabNavInFlight(tabId)).toBe(true);
      expect(latestCtrlRef.current?.errorMessage).toBeNull();

      // Supersede with Nav3 while Nav2 is still in flight; Nav2 resolving must NOT clear Nav3's in-flight flag.
      const seq3 = seq2 + 1;
      useLayoutStore.getState().updateBrowserTabState(tabId, {
        url: "http://localhost:5173/third",
        navigationSeq: seq3,
      });
      const tab3 = readTab();
      await act(async () => {
        root.render(
          createElement(BrowserControllerHarness, {
            activeTab: tab3,
            viewport: fakeViewport,
            onController: (ctrl) => {
              latestCtrlRef.current = ctrl;
            },
          }),
        );
      });
      expect(deferredNavs).toHaveLength(3);
      await act(async () => {
        deferredNavs[1]?.resolve("http://localhost:5173/second");
      });
      expect(isBrowserTabNavInFlight(tabId)).toBe(true);
      expect(getCommittedBrowserNavSeq(tabId)).toBe(seq3);

      // Settling latest Nav3 clears in-flight state cleanly.
      await act(async () => {
        deferredNavs[2]?.resolve("http://localhost:5173/third");
      });
      expect(isBrowserTabNavInFlight(tabId)).toBe(false);
      expect(latestCtrlRef.current?.errorMessage).toBeNull();

      // 2. Eviction while occluded/hidden (`!canRenderNative`) must defer recreation until visible again.
      await act(async () => {
        useDialogStore.getState().enterModalScope("test-hide-browser");
      });
      await act(async () => {
        events.emit({ type: "evicted", tabId });
      });
      expect(deferredNavs).toHaveLength(3);

      // Leaving modal restores `canRenderNative === true` and triggers deferred recreation once.
      await act(async () => {
        useDialogStore.getState().leaveModalScope("test-hide-browser");
      });
      expect(deferredNavs).toHaveLength(4);
      expect(deferredNavs[3]?.url).toBe("http://localhost:5173/third");
      await act(async () => {
        deferredNavs[3]?.resolve("http://localhost:5173/third");
      });
      expect(isBrowserTabNavInFlight(tabId)).toBe(false);
    } finally {
      useDialogStore.getState().leaveModalScope("test-hide-browser");
      await act(async () => {
        root.unmount();
      });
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
      Object.defineProperty(globalThis, "requestAnimationFrame", {
        value: originalRaf,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "cancelAnimationFrame", {
        value: originalCancelRaf,
        configurable: true,
        writable: true,
      });
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = prevAct;
    }
  });

  test("routes validated active-tab new_window_requested events and blocks unsafe or inactive requests", () => {
    const tEn = i18n.getFixedT("en-US");
    const tab1 = useLayoutStore.getState().openBrowserTab({
      url: "http://localhost:5173/home",
      title: "Home",
    });
    const tab2 = useLayoutStore.getState().openBrowserTab({
      url: "http://localhost:5173/other",
      title: "Other",
    });
    // tab2 is currently active; background tab1 cannot hijack navigation.
    handleBrowserHostEvent(
      {
        type: "new_window_requested",
        tabId: tab1,
        url: "https://example.com/from-background",
      },
      null,
      tEn,
    );
    expect(useLayoutStore.getState().browserTabs).toHaveLength(2);

    // Unsafe URLs from the active tab are ignored.
    for (const unsafe of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "about:blank",
      "http://tauri.localhost/secret",
    ]) {
      handleBrowserHostEvent(
        { type: "new_window_requested", tabId: tab2, url: unsafe },
        null,
        tEn,
      );
    }
    expect(useLayoutStore.getState().browserTabs).toHaveLength(2);

    // Valid http(s) URL from the active tab opens a new right-pane browser tab safely.
    handleBrowserHostEvent(
      {
        type: "new_window_requested",
        tabId: tab2,
        url: "https://example.com/docs",
      },
      null,
      tEn,
    );
    const tabs = useLayoutStore.getState().browserTabs;
    expect(tabs).toHaveLength(3);
    expect(tabs[2]?.url).toBe("https://example.com/docs");
  });
});
