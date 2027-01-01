/**
 * Interactive hook tests covering `useBrowserPaneController` toast error reporting,
 * non-destructive element-picker startup failures, stop-loading dispatch, and
 * `useBrowserTabsLifecycle` navigation history boundary propagation.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { BrowserPreviewEventPayload } from "@pamu/contracts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  createToastCapture,
  type ToastCapture,
} from "#test/support/toastCapture";
import {
  createCommandFailure,
  createEventChannel,
  installTestTransports,
} from "#test/support/transportHarness";
import { useBrowserPaneController } from "@/features/workspace/browser/useBrowserPaneController";
import { useBrowserTabsLifecycle } from "@/features/workspace/browser/useBrowserTabsLifecycle";
import { type BrowserSidePaneTab, useLayoutStore } from "@/state";

let activeRoot: Root | null = null;
let restoreTransport: (() => void) | null = null;
let toastCapture: ToastCapture | null = null;
let restoreGlobals: (() => void) | null = null;

function installMinimalBrowserGlobals(): () => void {
  const globals = globalThis as Record<string, unknown>;
  const keys = [
    "IS_REACT_ACT_ENVIRONMENT",
    "window",
    "document",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "ResizeObserver",
  ] as const;
  const saved = keys.map((key) => ({
    key,
    had: key in globals,
    value: globals[key],
  }));

  globals.IS_REACT_ACT_ENVIRONMENT = true;
  if (!("window" in globals)) {
    globals.window = {
      event: undefined,
      HTMLIFrameElement: class {},
      innerWidth: 1280,
      innerHeight: 800,
      devicePixelRatio: 1,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }
  if (!("document" in globals)) {
    globals.document = {
      visibilityState: "visible",
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }
  if (!("requestAnimationFrame" in globals)) {
    globals.requestAnimationFrame = (callback: () => void) => {
      callback();
      return 1;
    };
  }
  if (!("cancelAnimationFrame" in globals)) {
    globals.cancelAnimationFrame = () => {};
  }
  if (!("ResizeObserver" in globals)) {
    globals.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
  }

  return () => {
    for (const entry of saved) {
      if (entry.had) {
        globals[entry.key] = entry.value;
      } else {
        delete globals[entry.key];
      }
    }
  };
}

function ControllerHarness({
  currentTab,
  onCtrl,
}: {
  currentTab: BrowserSidePaneTab;
  onCtrl: (ctrl: ReturnType<typeof useBrowserPaneController>) => void;
}) {
  onCtrl(useBrowserPaneController(currentTab));
  return null;
}

function LifecycleHarness() {
  useBrowserTabsLifecycle({
    showRightSidePane: true,
    activeThreadId: null,
  });
  return null;
}

function createHookContainer(): HTMLElement {
  const ownerDocument = {
    nodeType: 9,
    defaultView: null,
    addEventListener: () => {},
    removeEventListener: () => {},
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
    addEventListener: () => {},
    removeEventListener: () => {},
    appendChild: () => {},
    removeChild: () => {},
    insertBefore: () => {},
  } as unknown as HTMLElement;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  restoreGlobals = installMinimalBrowserGlobals();
});

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  restoreTransport?.();
  restoreTransport = null;
  toastCapture?.dispose();
  toastCapture = null;
  resetAppStateForTests();
  restoreGlobals?.();
  restoreGlobals = null;
});

describe("useBrowserPaneController error toasts and non-destructive picker failure", () => {
  test("surfaces error toasts for every rejected toolbar action and keeps native WebView on picker failure", async () => {
    toastCapture = createToastCapture();
    const events = createEventChannel<BrowserPreviewEventPayload>();
    let shouldFailPickerStart = true;
    const stopCalls: string[] = [];

    restoreTransport = installTestTransports({
      shell: {
        subscribeBrowserPreviewEvents: events.subscribe,
        navigateBrowserPreview: async ({ url }) => url,
        syncBrowserPreviewBounds: async () => {},
        browserPreviewGoBack: async () => {
          throw createCommandFailure("host_command_failed", null);
        },
        browserPreviewGoForward: async () => {
          throw createCommandFailure("host_command_failed", null);
        },
        reloadBrowserPreview: async () => {
          throw createCommandFailure("host_command_failed", null);
        },
        stopBrowserPreview: async (tabId) => {
          stopCalls.push(tabId);
          throw createCommandFailure("host_command_failed", null);
        },
        openExternalUrl: async () => {
          throw createCommandFailure("host_open_failed", null);
        },
        popupBrowserMoreMenu: async () => {
          throw createCommandFailure("host_command_failed", null);
        },
        startBrowserElementPicker: async () => {
          if (shouldFailPickerStart) {
            throw createCommandFailure("host_command_failed", null);
          }
        },
        cancelBrowserElementPicker: async () => {
          throw createCommandFailure("host_command_failed", null);
        },
      },
    });

    const tabId = useLayoutStore.getState().openBrowserTab({
      url: "http://localhost:5173/dashboard",
      title: "Dashboard",
    });
    const tab = useLayoutStore
      .getState()
      .browserTabs.find((entry) => entry.tabId === tabId);
    expect(tab).toBeDefined();
    if (!tab) return;

    let latestCtrl: ReturnType<typeof useBrowserPaneController> | null = null;
    activeRoot = createRoot(createHookContainer());
    await act(async () => {
      activeRoot?.render(
        createElement(ControllerHarness, {
          currentTab: tab,
          onCtrl: (ctrl) => {
            latestCtrl = ctrl;
          },
        }),
      );
      await flushMicrotasks();
    });
    expect(latestCtrl).not.toBeNull();

    const getCtrl = () => {
      if (!latestCtrl) throw new Error("controller not mounted");
      return latestCtrl;
    };

    // Rejected startBrowserElementPicker must toast and keep pane errorMessage === null.
    await act(async () => {
      getCtrl().toggleElementPicker();
      await flushMicrotasks();
    });
    expect(getCtrl().isPickingElement).toBe(false);
    expect(getCtrl().errorMessage).toBeNull();
    expect(toastCapture.toasts.at(-1)?.data?.errorKey).toBe(
      "browserPreview.errorPickerFailed",
    );

    // Start succeeds, then cancelling rejects -> surfaces cancel picker toast.
    shouldFailPickerStart = false;
    await act(async () => {
      getCtrl().toggleElementPicker();
      await flushMicrotasks();
    });
    expect(getCtrl().isPickingElement).toBe(true);
    await act(async () => {
      getCtrl().toggleElementPicker();
      await flushMicrotasks();
    });
    expect(getCtrl().isPickingElement).toBe(false);
    expect(toastCapture.toasts.at(-1)?.data?.errorKey).toBe(
      "browserPreview.errorCancelPickerFailed",
    );

    // Every remaining toolbar action rejection must emit its localized fallback toast.
    await act(async () => {
      getCtrl().goBack();
      await flushMicrotasks();
    });
    expect(toastCapture.toasts.at(-1)?.data?.errorKey).toBe(
      "browserPreview.errorGoBackFailed",
    );

    await act(async () => {
      getCtrl().goForward();
      await flushMicrotasks();
    });
    expect(toastCapture.toasts.at(-1)?.data?.errorKey).toBe(
      "browserPreview.errorGoForwardFailed",
    );

    await act(async () => {
      getCtrl().reload();
      await flushMicrotasks();
    });
    expect(toastCapture.toasts.at(-1)?.data?.errorKey).toBe(
      "browserPreview.errorReloadFailed",
    );

    await act(async () => {
      getCtrl().stop();
      await flushMicrotasks();
    });
    expect(stopCalls).toEqual([tabId]);
    expect(toastCapture.toasts.at(-1)?.data?.errorKey).toBe(
      "browserPreview.errorStopFailed",
    );

    await act(async () => {
      getCtrl().openCurrentExternal();
      await flushMicrotasks();
    });
    expect(toastCapture.toasts.at(-1)?.data?.errorKey).toBe(
      "errors.openExternalUrlFailed",
    );

    await act(async () => {
      getCtrl().openNativeMoreMenu({ x: 100, y: 80 }, [
        {
          action: "open_external",
          label: "Open in default browser",
          enabled: true,
          separatorBefore: false,
        },
      ]);
      await flushMicrotasks();
    });
    expect(toastCapture.toasts.at(-1)?.data?.errorKey).toBe(
      "browserPreview.errorMoreMenuFailed",
    );
    expect(getCtrl().errorMessage).toBeNull();
  });
});

describe("useBrowserTabsLifecycle navigation history flags", () => {
  test("updates canGoBack, canGoForward, and isLoading from host navigated events", async () => {
    const events = createEventChannel<BrowserPreviewEventPayload>();
    restoreTransport = installTestTransports({
      shell: {
        subscribeBrowserPreviewEvents: events.subscribe,
        syncBrowserPreviewBounds: async () => {},
        closeBrowserPreview: async () => {},
      },
    });

    const tabId = useLayoutStore.getState().openBrowserTab({
      url: "http://localhost:5173/",
      title: "Home",
    });

    const initialTab = useLayoutStore
      .getState()
      .browserTabs.find((entry) => entry.tabId === tabId);
    expect(initialTab?.canGoBack).toBe(false);
    expect(initialTab?.canGoForward).toBe(false);

    activeRoot = createRoot(createHookContainer());
    await act(async () => {
      activeRoot?.render(createElement(LifecycleHarness));
      await flushMicrotasks();
    });

    await act(async () => {
      events.emit({
        type: "navigated",
        tabId,
        url: "http://localhost:5173/dashboard",
        isLoading: true,
        canGoBack: true,
        canGoForward: false,
      });
    });

    const afterNavigate = useLayoutStore
      .getState()
      .browserTabs.find((entry) => entry.tabId === tabId);
    expect(afterNavigate?.isLoading).toBe(true);
    expect(afterNavigate?.canGoBack).toBe(true);
    expect(afterNavigate?.canGoForward).toBe(false);

    await act(async () => {
      events.emit({
        type: "navigated",
        tabId,
        url: "http://localhost:5173/",
        isLoading: false,
        canGoBack: false,
        canGoForward: true,
      });
    });

    const afterBack = useLayoutStore
      .getState()
      .browserTabs.find((entry) => entry.tabId === tabId);
    expect(afterBack?.isLoading).toBe(false);
    expect(afterBack?.canGoBack).toBe(false);
    expect(afterBack?.canGoForward).toBe(true);
  });
});
