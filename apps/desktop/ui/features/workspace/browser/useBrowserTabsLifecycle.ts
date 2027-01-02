/**
 * Shell-level lifecycle hook owning native child WebView browser IPC events, LRU/tab disposal,
 * global occlusion hiding (inactive tab, collapsed pane, or blocking modal), and DOM picker routing.
 */
import type { BrowserPreviewEventPayload } from "@pamu/contracts";
import type { TFunction } from "i18next";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  closeBrowserPreview,
  subscribeBrowserPreviewEvents,
  syncBrowserPreviewBounds,
} from "@/agent/shell";
import { notifySelectionQuoteLimit } from "@/components/selection-bar";
import { attachAsyncSubscription } from "@/lib/asyncSubscription";
import {
  buildWebElementSelectionQuote,
  DEFAULT_BROWSER_URL,
  formatBrowserTabTitle,
  normalizeBrowserAddressInput,
} from "@/lib/browser-preview";
import {
  appToast,
  createSelectionQuoteId,
  homeQuoteScope,
  selectIsBlockingModalOpen,
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useSelectionQuoteStore,
} from "@/state";
import {
  clearCommittedBrowserNavSeq,
  HIDDEN_BROWSER_BOUNDS,
} from "./browserViewportSync";

// Compares two URLs ignoring only fragment (`#hash`) differences.
function isSameUrlWithoutHash(a: string, b: string): boolean {
  try {
    const parsedA = new URL(a);
    const parsedB = new URL(b);
    parsedA.hash = "";
    parsedB.hash = "";
    return parsedA.toString() === parsedB.toString();
  } catch {
    return a.split("#")[0] === b.split("#")[0];
  }
}

export interface UseBrowserTabsLifecycleParams {
  showRightSidePane: boolean;
  activeThreadId: string | null;
}

// Dispatches one host browser preview event to layout tabs, eviction tracking, or the composer quote queue.
export function handleBrowserHostEvent(
  event: BrowserPreviewEventPayload,
  activeThreadId: string | null,
  t: TFunction,
): void {
  const layout = useLayoutStore.getState();
  if (event.type === "evicted") {
    clearCommittedBrowserNavSeq(event.tabId);
    return;
  }
  if (event.type === "new_window_requested") {
    if (
      layout.activeSidePaneTabId !== event.tabId ||
      !layout.browserTabs.some((tab) => tab.tabId === event.tabId)
    ) {
      return;
    }
    const normalized = normalizeBrowserAddressInput(event.url);
    if (!normalized.ok || normalized.url === DEFAULT_BROWSER_URL) return;
    layout.openBrowserTab({ url: normalized.url });
    return;
  }
  if (event.type === "navigated") {
    const current = layout.browserTabs.find((tab) => tab.tabId === event.tabId);
    const shouldClearSource =
      Boolean(current?.sourceFile) &&
      !isSameUrlWithoutHash(current?.url ?? "", event.url);
    layout.updateBrowserTabState(event.tabId, {
      url: event.url,
      isLoading: event.isLoading,
      ...(shouldClearSource ? { sourceFile: null } : {}),
      title: formatBrowserTabTitle({
        title: current?.url === event.url ? current.title : null,
        url: event.url,
        fallback: t("browserPreview.defaultTabTitle"),
      }),
    });
    return;
  }
  if (event.type === "title_changed") {
    const current = layout.browserTabs.find((tab) => tab.tabId === event.tabId);
    layout.updateBrowserTabState(event.tabId, {
      title: formatBrowserTabTitle({
        title: event.title,
        url: current?.url ?? "about:blank",
        fallback: t("browserPreview.defaultTabTitle"),
      }),
    });
    return;
  }
  if (event.type !== "element_picked") return;
  const quote = buildWebElementSelectionQuote(event.element);
  const quoteStore = useSelectionQuoteStore.getState();
  const scope = activeThreadId
    ? quoteStore.resolveTargetQuoteScope(activeThreadId)
    : homeQuoteScope(useNavigationStore.getState().activeWorkspaceId);
  const result = quoteStore.appendQuote(scope, {
    ...quote,
    id: createSelectionQuoteId(),
  });
  if (result.ok) {
    appToast.success(t("browserPreview.elementAddedToComposer"));
    return;
  }
  notifySelectionQuoteLimit(result.reason, t);
}

// Manages browser IPC event routing, tab disposal, and native child WebView occlusion hiding.
export function useBrowserTabsLifecycle({
  showRightSidePane,
  activeThreadId,
}: UseBrowserTabsLifecycleParams): void {
  const { t } = useTranslation();
  const browserTabs = useLayoutStore((state) => state.browserTabs);
  const activeSidePaneTabId = useLayoutStore(
    (state) => state.activeSidePaneTabId,
  );
  const hiddenByConversationFullView = useLayoutStore(
    (state) =>
      state.sidePaneFullView && state.fullViewSurface === "conversation",
  );
  const occluded = useDialogStore(selectIsBlockingModalOpen);
  const activeThreadIdRef = useRef(activeThreadId);
  activeThreadIdRef.current = activeThreadId;
  const previousTabIdsRef = useRef<Set<string>>(new Set());

  useEffect(
    () =>
      attachAsyncSubscription((isActive) =>
        subscribeBrowserPreviewEvents((event) => {
          if (isActive()) {
            handleBrowserHostEvent(event, activeThreadIdRef.current, t);
          }
        }),
      ),
    [t],
  );

  useEffect(() => {
    const nextIds = new Set(browserTabs.map((tab) => tab.tabId));
    for (const prevId of previousTabIdsRef.current) {
      if (!nextIds.has(prevId)) {
        clearCommittedBrowserNavSeq(prevId);
        void closeBrowserPreview(prevId).catch(() => {});
      }
    }
    previousTabIdsRef.current = nextIds;
  }, [browserTabs]);

  useEffect(() => {
    for (const tab of browserTabs) {
      if (
        !showRightSidePane ||
        hiddenByConversationFullView ||
        occluded ||
        tab.tabId !== activeSidePaneTabId
      ) {
        void syncBrowserPreviewBounds({
          tabId: tab.tabId,
          bounds: HIDDEN_BROWSER_BOUNDS,
        }).catch(() => {});
      }
    }
  }, [
    activeSidePaneTabId,
    hiddenByConversationFullView,
    occluded,
    browserTabs,
    showRightSidePane,
  ]);
}
