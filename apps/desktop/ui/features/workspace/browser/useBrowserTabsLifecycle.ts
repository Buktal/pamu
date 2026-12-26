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
  formatBrowserTabTitle,
} from "@/lib/browser-preview";
import {
  appToast,
  createSelectionQuoteId,
  homeQuoteScope,
  selectIsNativeWebviewOccluded,
  useDialogStore,
  useLayoutStore,
  useNavigationStore,
  useSelectionQuoteStore,
} from "@/state";

const HIDDEN_BOUNDS = {
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  visible: false,
} as const;

export interface UseBrowserTabsLifecycleParams {
  showRightSidePane: boolean;
  activeThreadId: string | null;
}

// Dispatches one host browser preview event to layout tabs or the active composer quote queue.
function handleBrowserHostEvent(
  event: BrowserPreviewEventPayload,
  activeThreadId: string | null,
  t: TFunction,
): void {
  const layout = useLayoutStore.getState();
  if (event.type === "navigated") {
    const current = layout.browserTabs.find((tab) => tab.tabId === event.tabId);
    layout.updateBrowserTabState(event.tabId, {
      url: event.url,
      isLoading: event.isLoading,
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
  const occluded = useDialogStore(selectIsNativeWebviewOccluded);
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
      if (!nextIds.has(prevId))
        void closeBrowserPreview(prevId).catch(() => {});
    }
    previousTabIdsRef.current = nextIds;
  }, [browserTabs]);

  useEffect(() => {
    for (const tab of browserTabs) {
      if (!showRightSidePane || occluded || tab.tabId !== activeSidePaneTabId) {
        void syncBrowserPreviewBounds({
          tabId: tab.tabId,
          bounds: HIDDEN_BOUNDS,
        }).catch(() => {});
      }
    }
  }, [activeSidePaneTabId, occluded, browserTabs, showRightSidePane]);
}
