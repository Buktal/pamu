/**
 * Regression tests for desktop shortcut inert isolation, macOS shortcut recording accelerator pause,
 * Windows explicit quit-app shortcut visibility, and Linux tray availability UX.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { HostPlatform, ShortcutBindingOverride } from "@pamu/contracts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { CloseToTraySettingRow } from "@/features/settings/general/GeneralSettingsSection";
import { ShortcutsSettingsSection } from "@/features/settings/ShortcutsSettingsSection";
import {
  type ShortcutRecorderState,
  useShortcutRecorder,
} from "@/features/settings/useShortcutRecorder";
import { useThreadSearch } from "@/features/threads/useThreadSearch";
import i18n from "@/i18n";
import { appShortcutRegistry, type ShortcutId } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";

interface FakeDomHarness {
  container: HTMLElement;
  listeners: Map<string, Set<(ev: KeyboardEvent) => void>>;
}

function installMinimalReactDom(): FakeDomHarness {
  const listeners = new Map<string, Set<(ev: KeyboardEvent) => void>>();
  const fakeDoc = {
    nodeType: 9,
    body: { nodeType: 1, tagName: "BODY" },
    activeElement: null,
    defaultView: null as unknown,
    addEventListener() {},
    removeEventListener() {},
  };
  const fakeWindow = {
    event: undefined,
    HTMLIFrameElement: class {},
    document: fakeDoc,
    addEventListener(type: string, fn: (ev: KeyboardEvent) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type: string, fn: (ev: KeyboardEvent) => void) {
      listeners.get(type)?.delete(fn);
    },
  };
  fakeDoc.defaultView = fakeWindow;
  Object.defineProperty(globalThis, "window", {
    value: fakeWindow,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: fakeDoc,
    configurable: true,
    writable: true,
  });
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;

  const container = {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument: fakeDoc,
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
  return { container, listeners };
}

function makeKeyboardEvent(
  init: Partial<KeyboardEvent>,
): KeyboardEvent & { prevented: boolean; stopped: boolean } {
  const ev = {
    key: "",
    code: "",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 0,
    defaultPrevented: false,
    prevented: false,
    stopped: false,
    composedPath: () => [],
    preventDefault() {
      ev.prevented = true;
      ev.defaultPrevented = true;
    },
    stopPropagation() {
      ev.stopped = true;
    },
    ...init,
  };
  return ev as unknown as KeyboardEvent & {
    prevented: boolean;
    stopped: boolean;
  };
}

function ThreadSearchInertHarness({
  containerRef,
  onInterrupt,
}: {
  containerRef: { readonly current: Element | null };
  onInterrupt: () => Promise<void>;
}) {
  useThreadSearch({
    threadId: "t-inert",
    rows: [],
    anchorNonce: 0,
    hasPendingInteraction: false,
    activeTurnInterruptible: true,
    containerRef,
    onInterrupt,
  });
  return null;
}

function RecorderHarness({
  platform,
  onCommit,
  onState,
}: {
  platform: HostPlatform;
  onCommit: (id: ShortcutId, binding: ShortcutBindingOverride | null) => void;
  onState: (state: ShortcutRecorderState) => void;
}) {
  const state = useShortcutRecorder({
    platform,
    overrides: {},
    onCommit,
  });
  onState(state);
  return null;
}

describe("shortcut inert isolation, macOS recording pause, Windows quit-app, and Linux tray UX", () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalActFlag = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  let root: Root | null = null;

  afterEach(async () => {
    try {
      if (root) {
        await act(async () => {
          root?.unmount();
        });
      }
    } finally {
      root = null;
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        Object.defineProperty(globalThis, "window", {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
      }
      if (originalDocument === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Object.defineProperty(globalThis, "document", {
          value: originalDocument,
          configurable: true,
          writable: true,
        });
      }
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = originalActFlag;
      resetTestTransports();
      resetAppStateForTests();
    }
  });

  test("useThreadSearch skips Escape-to-stop while its container sits inside an inert ancestor (sidePaneFullView)", async () => {
    const { container } = installMinimalReactDom();
    let inertActive = true;
    const containerEl = {
      closest(selector: string) {
        return selector.includes("inert") && inertActive ? containerEl : null;
      },
    } as unknown as Element;

    let interruptCount = 0;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ThreadSearchInertHarness, {
          containerRef: { current: containerEl },
          onInterrupt: async () => {
            interruptCount += 1;
          },
        }),
      );
    });

    // While inert (sidePaneFullView covering main thread), Escape must NOT interrupt hidden main thread.
    const hiddenEsc = makeKeyboardEvent({ key: "Escape" });
    expect(
      appShortcutRegistry.dispatch(hiddenEsc, {
        platform: "windows",
        modalOpen: false,
      }),
    ).toBeNull();
    expect(interruptCount).toBe(0);

    // Once inert clears, Escape interrupts the active turn normally.
    inertActive = false;
    const visibleEsc = makeKeyboardEvent({ key: "Escape" });
    expect(
      appShortcutRegistry.dispatch(visibleEsc, {
        platform: "windows",
        modalOpen: false,
      }),
    ).toBe("close-view");
    expect(interruptCount).toBe(1);
  });

  test("useShortcutRecorder pauses macOS menu accelerators while recording and resumes on commit or cancel", async () => {
    const { container, listeners } = installMinimalReactDom();
    const recordingCalls: boolean[] = [];
    const committed: Array<{
      id: ShortcutId;
      binding: ShortcutBindingOverride | null;
    }> = [];
    installTestTransports({
      shell: {
        setShortcutRecording: async (recording) => {
          recordingCalls.push(recording);
        },
      },
    });

    let recorder!: ShortcutRecorderState;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(RecorderHarness, {
          platform: "macos",
          onCommit: (id, binding) => committed.push({ id, binding }),
          onState: (state) => {
            recorder = state;
          },
        }),
      );
    });

    // Starting recording pauses macOS native accelerators.
    await act(async () => {
      recorder.startRecording("search-threads");
    });
    expect(recordingCalls).toEqual([true]);

    // Reserved Cmd+C produces inline feedback without stopping recording.
    await act(async () => {
      const ev = makeKeyboardEvent({ key: "c", metaKey: true });
      for (const fn of listeners.get("keydown") ?? []) fn(ev);
    });
    expect(recorder.recordingId).toBe("search-threads");
    expect(recorder.feedback?.detail).toEqual({ kind: "reserved" });

    // macOS Cmd+Option+K physical keycode fallback captures cleanly and resumes accelerators.
    await act(async () => {
      const ev = makeKeyboardEvent({
        key: "˚",
        code: "KeyK",
        metaKey: true,
        altKey: true,
      });
      for (const fn of listeners.get("keydown") ?? []) fn(ev);
    });
    expect(committed).toEqual([
      {
        id: "search-threads",
        binding: {
          key: "k",
          requiresMod: true,
          requiresAlt: true,
          requiresShift: false,
        },
      },
    ]);
    expect(recorder.recordingId).toBeNull();
    expect(recordingCalls).toEqual([true, false]);

    // Starting and canceling with Escape also resumes native accelerators.
    await act(async () => {
      recorder.startRecording("toggle-sidebar");
    });
    expect(recordingCalls).toEqual([true, false, true]);
    await act(async () => {
      const ev = makeKeyboardEvent({ key: "Escape" });
      for (const fn of listeners.get("keydown") ?? []) fn(ev);
    });
    expect(recorder.recordingId).toBeNull();
    expect(recordingCalls).toEqual([true, false, true, false]);
  });

  test("renders Windows quit-app Ctrl+Shift+Q row in ShortcutsSettingsSection and disables tray toggle when trayAvailable is false", async () => {
    await i18n.changeLanguage("en-US");
    useSettingsStore.setState({
      hostInfo: {
        version: "0.6.0",
        platform: "windows",
        logDir: null,
        trayAvailable: true,
      },
    });
    const winShortcutsHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ShortcutsSettingsSection />
      </I18nextProvider>,
    );
    expect(winShortcutsHtml).toContain("shortcut-row-quit-app");
    expect(winShortcutsHtml).toContain("shortcut-record-quit-app");
    expect(winShortcutsHtml).toContain("Quit Pamu");
    expect(winShortcutsHtml).toContain("Ctrl");
    expect(winShortcutsHtml).toContain("Shift");
    expect(winShortcutsHtml).toContain(">Q<");

    // When host reports trayAvailable = false (e.g., Linux without StatusNotifierWatcher), disable toggle and explain plainly.
    const linuxNoTrayHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <CloseToTraySettingRow
          closeToTray={true}
          trayAvailable={false}
          highlighted={false}
          onToggle={() => {}}
        />
      </I18nextProvider>,
    );
    expect(linuxNoTrayHtml).toContain("close-to-tray-setting-row");
    expect(linuxNoTrayHtml).toContain("does not provide a system tray host");
    const toggleTag =
      linuxNoTrayHtml.match(
        /<[^>]*data-testid="close-to-tray-toggle"[^>]*>/,
      )?.[0] ?? "";
    expect(toggleTag).toContain('data-disabled=""');
    expect(toggleTag).toContain('aria-checked="false"');

    // When host reports trayAvailable = true, keep toggle enabled and display normal description.
    const linuxTrayHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <CloseToTraySettingRow
          closeToTray={true}
          trayAvailable={true}
          highlighted={false}
          onToggle={() => {}}
        />
      </I18nextProvider>,
    );
    expect(linuxTrayHtml).toContain("Hides the window when closed");
    const enabledToggleTag =
      linuxTrayHtml.match(
        /<[^>]*data-testid="close-to-tray-toggle"[^>]*>/,
      )?.[0] ?? "";
    expect(enabledToggleTag).not.toContain('data-disabled=""');
    expect(enabledToggleTag).toContain('aria-checked="true"');
  });
});
