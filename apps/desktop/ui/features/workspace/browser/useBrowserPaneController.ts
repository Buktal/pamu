/**
 * Per-tab controller hook synchronizing address bar input, navigation/history commands,
 * element-picker toggle state, and zoom-adjusted native child WebView bounds.
 */
import type { BrowserViewportBounds } from "@pamu/contracts";
import {
  type RefObject,
  useCallback,
  useEffect,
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
  reloadBrowserPreview,
  startBrowserElementPicker,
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
  selectIsNativeWebviewOccluded,
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";

const HIDDEN_BOUNDS: BrowserViewportBounds = {
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  visible: false,
};

let explicitNavCounter = 1;

// Measures a viewport container's logical rectangle scaled by the active WebView zoom factor.
function measureViewportBounds(
  element: HTMLDivElement | null,
  visible: boolean,
  zoomFactor: number,
): BrowserViewportBounds {
  if (!element || !visible) return HIDDEN_BOUNDS;
  const rect = element.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return HIDDEN_BOUNDS;
  return {
    x: rect.left * zoomFactor,
    y: rect.top * zoomFactor,
    width: rect.width * zoomFactor,
    height: rect.height * zoomFactor,
    visible: true,
  };
}

// Tracks host picker events and manages element-picker active state for one browser tab.
function useBrowserPickerState(
  tabId: string,
  canInteract: boolean,
  onError: (message: string) => void,
) {
  const { t } = useTranslation();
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
      void cancelBrowserElementPicker(tabId).catch(() => {});
      return;
    }
    setIsPickingElement(true);
    void startBrowserElementPicker(tabId).catch(() => {
      setIsPickingElement(false);
      onError(t("browserPreview.errorPickerFailed"));
    });
  }, [canInteract, isPickingElement, onError, t, tabId]);

  return { isPickingElement, setIsPickingElement, toggleElementPicker };
}

// Tracks viewport/window resize updates to push zoom-adjusted native child WebView bounds.
function useBrowserViewportSync(
  tabId: string,
  viewportRef: RefObject<HTMLDivElement | null>,
  canRenderNative: boolean,
  zoomFactor: number,
) {
  const pushCurrentBounds = useCallback(() => {
    const bounds = measureViewportBounds(
      viewportRef.current,
      canRenderNative,
      zoomFactor,
    );
    void syncBrowserPreviewBounds({ tabId, bounds }).catch(() => {});
  }, [canRenderNative, tabId, viewportRef, zoomFactor]);

  useEffect(() => {
    let rafId: number | null = null;
    const scheduleSync = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        pushCurrentBounds();
      });
    };
    scheduleSync();
    const element = viewportRef.current;
    const observer =
      element && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(scheduleSync)
        : null;
    if (element) observer?.observe(element);
    window.addEventListener("resize", scheduleSync);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", scheduleSync);
      void syncBrowserPreviewBounds({ tabId, bounds: HIDDEN_BOUNDS }).catch(
        () => {},
      );
    };
  }, [pushCurrentBounds, tabId, viewportRef]);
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
      void cancelBrowserElementPicker(tab.tabId).catch(() => {});
      void navigateBrowserPreview({
        tabId: tab.tabId,
        url: DEFAULT_BROWSER_URL,
        bounds: HIDDEN_BOUNDS,
      }).catch(() => {});
      return;
    }
    const bounds = measureViewportBounds(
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

// Manages native child WebView bounds sync, navigation commands, and picker state for one tab.
export function useBrowserPaneController(tab: BrowserSidePaneTab) {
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
  const occluded = useDialogStore(selectIsNativeWebviewOccluded);
  const zoomPercent = useSettingsStore((state) => state.settings.uiZoomPercent);
  const zoomFactor = (zoomPercent > 0 ? zoomPercent : 100) / 100;
  const isTabVisible =
    activeView === "home" &&
    sidePaneOpen &&
    activeTabId === tab.tabId &&
    !occluded;
  const canRenderNative =
    isTabVisible && tab.url !== DEFAULT_BROWSER_URL && errorMessage === null;

  const picker = useBrowserPickerState(
    tab.tabId,
    tab.url !== DEFAULT_BROWSER_URL && errorMessage === null,
    setErrorMessage,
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
        navigationSeq: Date.now() * 1000 + (explicitNavCounter % 1000),
      });
    },
    [picker.setIsPickingElement, t, tab.tabId],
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
    goBack: () => void browserPreviewGoBack(tab.tabId).catch(() => {}),
    goForward: () => void browserPreviewGoForward(tab.tabId).catch(() => {}),
    reload: () => {
      picker.setIsPickingElement(false);
      void reloadBrowserPreview(tab.tabId).catch(() => {});
    },
    toggleElementPicker: picker.toggleElementPicker,
    openCurrentExternal: () => {
      if (tab.url !== DEFAULT_BROWSER_URL) {
        void openExternalUrl(tab.url).catch(() => {});
      }
    },
  };
}
