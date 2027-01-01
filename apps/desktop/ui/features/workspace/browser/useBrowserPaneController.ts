/**
 * Per-tab controller hook synchronizing address bar input, navigation/history commands,
 * element-picker toggle state, and zoom-adjusted native child WebView bounds.
 */
import type { BrowserMoreMenuItem } from "@pamu/contracts";
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  browserPreviewGoBack,
  browserPreviewGoForward,
  cancelBrowserElementPicker,
  navigateBrowserPreview,
  openExternalUrl,
  popupBrowserMoreMenu,
  reloadBrowserPreview,
  startBrowserElementPicker,
  stopBrowserPreview,
  subscribeBrowserPreviewEvents,
  syncBrowserPreviewBounds,
} from "@/agent/shell";
import { attachAsyncSubscription } from "@/lib/asyncSubscription";
import {
  DEFAULT_BROWSER_URL,
  normalizeBrowserAddressInput,
} from "@/lib/browser-preview";
import {
  appToast,
  type BrowserSidePaneTab,
  selectIsBlockingModalOpen,
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import {
  type BrowserMoreMenuAnchor,
  type BrowserMoreMenuHandlers,
  dispatchBrowserMoreMenuAction,
} from "./browserMoreMenu";
import {
  createBrowserBoundsPump,
  doesFloatingOverlayOccludeRect,
  HIDDEN_BROWSER_BOUNDS,
  measureClippedCssViewportRect,
  measureClippedViewportBounds,
  subscribeBrowserWindowVisibilitySync,
} from "./browserViewportSync";

let explicitNavCounter = 1;

// Tracks host picker events and manages element-picker active state for one browser tab.
function useBrowserPickerState(tabId: string, canInteract: boolean) {
  const [isPickingElement, setIsPickingElement] = useState(false);

  useEffect(
    () =>
      attachAsyncSubscription((isActive) =>
        subscribeBrowserPreviewEvents((event) => {
          if (!isActive() || event.tabId !== tabId) return;
          if (
            event.type === "element_picked" ||
            event.type === "picker_cancelled" ||
            (event.type === "navigated" && event.isLoading)
          ) {
            setIsPickingElement(false);
          }
        }),
      ),
    [tabId],
  );

  const toggleElementPicker = useCallback(() => {
    if (!canInteract) return;
    if (isPickingElement) {
      setIsPickingElement(false);
      void cancelBrowserElementPicker(tabId).catch((error) => {
        appToast.errorFromUnknown(
          error,
          "browserPreview.errorCancelPickerFailed",
        );
      });
      return;
    }
    setIsPickingElement(true);
    void startBrowserElementPicker(tabId).catch((error) => {
      setIsPickingElement(false);
      // Keep the active native WebView visible on transient picker startup failures.
      appToast.errorFromUnknown(error, "browserPreview.errorPickerFailed");
    });
  }, [canInteract, isPickingElement, tabId]);

  return { isPickingElement, setIsPickingElement, toggleElementPicker };
}

// Reports whether any open floating overlay geometrically overlaps the browser viewport stage.
function useFloatingOverlayOcclusion(
  viewportRef: RefObject<HTMLDivElement | null>,
  activeFloatingOverlays: ReadonlyMap<string, HTMLElement | null>,
): boolean {
  const [occluded, setOccluded] = useState(false);

  useEffect(() => {
    if (activeFloatingOverlays.size === 0) {
      setOccluded(false);
      return;
    }
    const evaluate = () => {
      const viewport = viewportRef.current;
      if (!viewport) {
        setOccluded((prev) => (prev ? false : prev));
        return;
      }
      const clipped = measureClippedCssViewportRect(viewport);
      if (!clipped) {
        setOccluded((prev) => (prev ? false : prev));
        return;
      }
      const next = doesFloatingOverlayOccludeRect(
        activeFloatingOverlays,
        clipped,
      );
      setOccluded((prev) => (prev === next ? prev : next));
    };
    evaluate();
    const rafId = requestAnimationFrame(evaluate);
    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(evaluate)
        : null;
    const mutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(evaluate)
        : null;
    const viewport = viewportRef.current;
    if (viewport) resizeObserver?.observe(viewport);
    for (const element of activeFloatingOverlays.values()) {
      if (!element) continue;
      resizeObserver?.observe(element);
      mutationObserver?.observe(element, {
        attributes: true,
        attributeFilter: [
          "style",
          "class",
          "hidden",
          "data-state",
          "data-side",
          "data-open",
          "data-closed",
        ],
        childList: true,
        subtree: true,
      });
      if (element.parentElement) {
        mutationObserver?.observe(element.parentElement, {
          attributes: true,
          attributeFilter: ["style", "data-side", "data-open", "data-closed"],
        });
      }
    }
    window.addEventListener("resize", evaluate);
    window.addEventListener("scroll", evaluate, true);
    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", evaluate);
      window.removeEventListener("scroll", evaluate, true);
    };
  }, [activeFloatingOverlays, viewportRef]);

  return activeFloatingOverlays.size > 0 && occluded;
}

// Tracks viewport, pane, sidebar, and transition updates via a single-flight latest-wins bounds pump.
function useBrowserViewportSync(
  tabId: string,
  viewportRef: RefObject<HTMLDivElement | null>,
  canRenderNative: boolean,
  zoomFactor: number,
) {
  const sidebarOpen = useLayoutStore((state) => state.sidebarOpen);
  const sidePaneOpen = useLayoutStore((state) => state.sidePaneOpen);
  const sidePaneFullView = useLayoutStore((state) => state.sidePaneFullView);
  const fullViewSurface = useLayoutStore((state) => state.fullViewSurface);
  const isShellResizing = useLayoutStore(
    (state) => state.sidebarResizing || state.sidePaneResizing,
  );
  const stateRef = useRef({ canRenderNative, zoomFactor });
  stateRef.current = { canRenderNative, zoomFactor };
  const pumpRef = useRef<ReturnType<typeof createBrowserBoundsPump> | null>(
    null,
  );

  useEffect(() => {
    const pump = createBrowserBoundsPump({
      measure: () =>
        measureClippedViewportBounds(
          viewportRef.current,
          stateRef.current.canRenderNative,
          stateRef.current.zoomFactor,
        ),
      send: (bounds) => syncBrowserPreviewBounds({ tabId, bounds }),
    });
    pumpRef.current = pump;
    pump.syncNow();

    const sync = () => pump.syncNow();
    const sidePane = viewportRef.current?.closest<HTMLElement>(
      '[data-shell-region="workspace-side-pane"]',
    );
    const sidebarFrame = document.querySelector<HTMLElement>(
      '[data-shell-region="shell-sidebar-frame"]',
    );
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    for (const node of [
      viewportRef.current,
      sidePane,
      sidebarFrame,
      document.documentElement,
    ]) {
      if (node) observer?.observe(node);
    }
    const visualViewport = window.visualViewport;
    window.addEventListener("resize", sync);
    visualViewport?.addEventListener("resize", sync);
    const unsubscribeVisibility = subscribeBrowserWindowVisibilitySync(pump);
    for (const node of [sidePane, sidebarFrame]) {
      node?.addEventListener("transitionend", sync);
      node?.addEventListener("transitioncancel", sync);
    }
    return () => {
      unsubscribeVisibility();
      pump.dispose();
      pumpRef.current = null;
      observer?.disconnect();
      window.removeEventListener("resize", sync);
      visualViewport?.removeEventListener("resize", sync);
      for (const node of [sidePane, sidebarFrame]) {
        node?.removeEventListener("transitionend", sync);
        node?.removeEventListener("transitioncancel", sync);
      }
      void syncBrowserPreviewBounds({
        tabId,
        bounds: HIDDEN_BROWSER_BOUNDS,
      }).catch(() => {});
    };
  }, [tabId, viewportRef]);

  useLayoutEffect(() => {
    if (!canRenderNative) {
      pumpRef.current?.hideNow();
      return;
    }
    void sidebarOpen;
    void sidePaneOpen;
    void sidePaneFullView;
    void fullViewSurface;
    void zoomFactor;
    pumpRef.current?.syncNow();
    const rafId = requestAnimationFrame(() => pumpRef.current?.syncNow());
    return () => cancelAnimationFrame(rafId);
  }, [
    canRenderNative,
    fullViewSurface,
    sidebarOpen,
    sidePaneFullView,
    sidePaneOpen,
    zoomFactor,
  ]);

  useEffect(() => {
    if (!isShellResizing || !canRenderNative) return;
    let rafId = 0;
    const tick = () => {
      pumpRef.current?.syncNow();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      pumpRef.current?.syncNow();
    };
  }, [canRenderNative, isShellResizing]);
}

// Drives explicit host navigation requests strictly on `navigationSeq` increments (never redirects).
function useBrowserNavigationEffect(params: {
  tab: BrowserSidePaneTab;
  viewportRef: RefObject<HTMLDivElement | null>;
  canRenderNative: boolean;
  zoomFactor: number;
  onError: (message: string | null) => void;
}) {
  const { t } = useTranslation();
  const lastHandledSeqRef = useRef<number | null>(null);
  const { tab, viewportRef, canRenderNative, zoomFactor, onError } = params;

  useEffect(() => {
    if (lastHandledSeqRef.current === tab.navigationSeq) return;
    lastHandledSeqRef.current = tab.navigationSeq;
    onError(null);
    if (tab.url === DEFAULT_BROWSER_URL) {
      void cancelBrowserElementPicker(tab.tabId).catch((error) => {
        appToast.errorFromUnknown(
          error,
          "browserPreview.errorCancelPickerFailed",
        );
      });
      void navigateBrowserPreview({
        tabId: tab.tabId,
        url: DEFAULT_BROWSER_URL,
        bounds: HIDDEN_BROWSER_BOUNDS,
      }).catch(() => {});
      return;
    }
    const bounds = measureClippedViewportBounds(
      viewportRef.current,
      canRenderNative,
      zoomFactor,
    );
    void navigateBrowserPreview({
      tabId: tab.tabId,
      url: tab.url,
      bounds,
    }).catch(() => {
      lastHandledSeqRef.current = null;
      onError(t("browserPreview.errorNavigationFailed"));
    });
  }, [
    canRenderNative,
    onError,
    t,
    tab.navigationSeq,
    tab.tabId,
    tab.url,
    viewportRef,
    zoomFactor,
  ]);
}

// Routes native popup-menu selections targeting `tabId` to the active toolbar handlers.
function useBrowserMoreMenuEvents(
  tabId: string,
  handlers: BrowserMoreMenuHandlers,
): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(
    () =>
      attachAsyncSubscription((isActive) =>
        subscribeBrowserPreviewEvents((event) => {
          if (
            !isActive() ||
            event.tabId !== tabId ||
            event.type !== "more_menu_action"
          ) {
            return;
          }
          dispatchBrowserMoreMenuAction(event.action, handlersRef.current);
        }),
      ),
    [tabId],
  );
}

// Wires native popup-menu invocation and action routing for a browser tab.
function useBrowserMoreMenuController(
  tabId: string,
  tabUrl: string,
  fileHandlers?: Pick<BrowserMoreMenuHandlers, "onViewSource" | "onRevealFile">,
) {
  const openCurrentExternal = useCallback(() => {
    if (tabUrl !== DEFAULT_BROWSER_URL) {
      void openExternalUrl(tabUrl).catch((error) => {
        appToast.errorFromUnknown(error, "errors.openExternalUrlFailed");
      });
    }
  }, [tabUrl]);

  useBrowserMoreMenuEvents(tabId, {
    onViewSource: fileHandlers?.onViewSource,
    onOpenExternal: openCurrentExternal,
    onRevealFile: fileHandlers?.onRevealFile,
  });

  const openNativeMoreMenu = useCallback(
    (anchor: BrowserMoreMenuAnchor, items: BrowserMoreMenuItem[]) => {
      void popupBrowserMoreMenu({
        tabId,
        x: anchor.x,
        y: anchor.y,
        items,
      }).catch((error) => {
        appToast.errorFromUnknown(error, "browserPreview.errorMoreMenuFailed");
      });
    },
    [tabId],
  );

  return { openCurrentExternal, openNativeMoreMenu };
}

function createBrowserNavActions(
  tabId: string,
  setIsPickingElement: (active: boolean) => void,
) {
  return {
    goBack: () => {
      void browserPreviewGoBack(tabId).catch((error) => {
        appToast.errorFromUnknown(error, "browserPreview.errorGoBackFailed");
      });
    },
    goForward: () => {
      void browserPreviewGoForward(tabId).catch((error) => {
        appToast.errorFromUnknown(error, "browserPreview.errorGoForwardFailed");
      });
    },
    reload: () => {
      setIsPickingElement(false);
      void reloadBrowserPreview(tabId).catch((error) => {
        appToast.errorFromUnknown(error, "browserPreview.errorReloadFailed");
      });
    },
    stop: () => {
      void stopBrowserPreview(tabId).catch((error) => {
        appToast.errorFromUnknown(error, "browserPreview.errorStopFailed");
      });
    },
  };
}

// Manages native child WebView bounds sync, navigation commands, and picker state for one tab.
export function useBrowserPaneController(
  tab: BrowserSidePaneTab,
  fileHandlers?: Pick<BrowserMoreMenuHandlers, "onViewSource" | "onRevealFile">,
) {
  const { t } = useTranslation();
  const [addressDraft, setAddressDraft] = useState(
    tab.url === DEFAULT_BROWSER_URL ? "" : tab.url,
  );
  const [addressError, setAddressError] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const activeView = useNavigationStore((state) => state.activeView);
  const sidePaneOpen = useLayoutStore((state) => state.sidePaneOpen);
  const activeTabId = useLayoutStore((state) => state.activeSidePaneTabId);
  const hiddenByConversationFullView = useLayoutStore(
    (state) =>
      state.sidePaneFullView && state.fullViewSurface === "conversation",
  );
  const isBlockingModal = useDialogStore(selectIsBlockingModalOpen);
  const activeFloatingOverlays = useDialogStore(
    (state) => state.activeFloatingOverlays,
  );
  const floatingOccluded = useFloatingOverlayOcclusion(
    viewportRef,
    activeFloatingOverlays,
  );
  const occluded = isBlockingModal || floatingOccluded;
  const zoomPercent = useSettingsStore((state) => state.settings.uiZoomPercent);
  const zoomFactor = (zoomPercent > 0 ? zoomPercent : 100) / 100;
  const isTabVisible =
    activeView === "home" &&
    sidePaneOpen &&
    !hiddenByConversationFullView &&
    activeTabId === tab.tabId &&
    !occluded;
  const canRenderNative =
    isTabVisible && tab.url !== DEFAULT_BROWSER_URL && errorMessage === null;

  const picker = useBrowserPickerState(
    tab.tabId,
    tab.url !== DEFAULT_BROWSER_URL && errorMessage === null,
  );
  useBrowserViewportSync(tab.tabId, viewportRef, canRenderNative, zoomFactor);
  useBrowserNavigationEffect({
    tab,
    viewportRef,
    canRenderNative,
    zoomFactor,
    onError: setErrorMessage,
  });

  useEffect(() => {
    setAddressDraft(tab.url === DEFAULT_BROWSER_URL ? "" : tab.url);
    setAddressError(false);
  }, [tab.url]);

  const navigateToRaw = useCallback(
    (raw: string) => {
      const normalized = normalizeBrowserAddressInput(raw);
      if (!normalized.ok) {
        const key =
          normalized.reason === "empty"
            ? "browserPreview.errorEmptyUrl"
            : normalized.reason === "unsupported_protocol"
              ? "browserPreview.errorUnsupportedProtocol"
              : "browserPreview.errorInvalidUrl";
        // Surface typos non-destructively so an active native WebView keeps rendering.
        setAddressError(true);
        appToast.error(t(key));
        return;
      }
      explicitNavCounter += 1;
      setAddressError(false);
      setErrorMessage(null);
      picker.setIsPickingElement(false);
      setAddressDraft(
        normalized.url === DEFAULT_BROWSER_URL ? "" : normalized.url,
      );
      useLayoutStore.getState().updateBrowserTabState(tab.tabId, {
        url: normalized.url,
        ...(normalized.url !== tab.url ? { sourceFile: null } : {}),
        navigationSeq: Date.now() * 1000 + (explicitNavCounter % 1000),
      });
    },
    [picker.setIsPickingElement, t, tab.tabId, tab.url],
  );

  const { openCurrentExternal, openNativeMoreMenu } =
    useBrowserMoreMenuController(tab.tabId, tab.url, fileHandlers);
  const navActions = createBrowserNavActions(
    tab.tabId,
    picker.setIsPickingElement,
  );

  return {
    viewportRef,
    addressDraft,
    addressError,
    setAddressDraft: (value: string) => {
      setAddressDraft(value);
      if (addressError) setAddressError(false);
    },
    errorMessage,
    isPickingElement: picker.isPickingElement,
    submitAddress: () => navigateToRaw(addressDraft),
    resetAddress: () => {
      setAddressDraft(tab.url === DEFAULT_BROWSER_URL ? "" : tab.url);
      setAddressError(false);
    },
    retry: () => navigateToRaw(addressDraft || tab.url),
    ...navActions,
    toggleElementPicker: picker.toggleElementPicker,
    openCurrentExternal,
    openNativeMoreMenu,
  };
}
