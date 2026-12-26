/**
 * Regression tests for shared theme MutationObserver ref-counting, file icon anti-flicker,
 * lazy KaTeX math detection, visibility-aware elapsed ticker throttling, and CommandFailure
 * errorId preservation across Usage Stats, Provider Instances, and Terminal Viewport.
 */

import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createToastCapture } from "#test/support/toastCapture";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  ensureMaterialIconsLoaded,
  resolveMaterialIconKey,
  resolveMaterialIconSvgFile,
  resolveMaterialIconUrl,
  WorkspaceFileIcon,
} from "@/components/file-icon";
import { MarkdownContent } from "@/components/markdown/MarkdownContent";
import { normalizeMarkdownMath } from "@/components/markdown/math/markdownMath";
import {
  browseProviderDirectory,
  browseProviderExecutable,
  buildProviderInstanceState,
  openProviderDocsWithToast,
} from "@/features/providers/status/useProviderInstances";
import { observeTerminalTheme } from "@/features/terminal/terminalTheme";
import { TerminalViewportController } from "@/features/terminal/terminalViewportController";
import { startLiveElapsedTicker } from "@/features/threads/turn/TurnMessageRows";
import { resolveUsageErrorMessage } from "@/features/usage/UsageStatsSection";
import i18n from "@/i18n";
import {
  type ResolvedThemeMode,
  readDocumentThemeMode,
  subscribeResolvedThemeMode,
  useResolvedThemeMode,
} from "@/lib/theme";
import { appToast } from "@/state";
import { createDefaultBuiltinInstances } from "@/state/settings/desktopSettingsModel";

function ThemeProbe() {
  return createElement("span", null, useResolvedThemeMode());
}

function installFakeDomGlobals(initialDark: boolean) {
  const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "document",
  );
  const originalObserverDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "MutationObserver",
  );

  const classes = new Set<string>(initialDark ? ["dark"] : []);
  const visibilityListeners = new Set<() => void>();
  let hidden = false;

  let constructCount = 0;
  let disconnectCount = 0;
  const observerCallbacks: Array<() => void> = [];

  class CountingMutationObserver {
    private readonly trigger: () => void;

    constructor(cb: MutationCallback) {
      constructCount += 1;
      this.trigger = () => {
        cb([], this);
      };
      observerCallbacks.push(this.trigger);
    }

    observe(): void {}

    disconnect(): void {
      disconnectCount += 1;
    }

    takeRecords(): MutationRecord[] {
      return [];
    }
  }

  const fakeDocument = {
    get hidden() {
      return hidden;
    },
    documentElement: {
      classList: {
        contains: (token: string) => classes.has(token),
        toggle: (token: string, force?: boolean) => {
          const next = force ?? !classes.has(token);
          if (next) classes.add(token);
          else classes.delete(token);
          return next;
        },
      },
    },
    addEventListener(type: string, listener: () => void) {
      if (type === "visibilitychange") {
        visibilityListeners.add(listener);
      }
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === "visibilitychange") {
        visibilityListeners.delete(listener);
      }
    },
  };

  Object.defineProperty(globalThis, "document", {
    value: fakeDocument,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "MutationObserver", {
    value: CountingMutationObserver,
    configurable: true,
    writable: true,
  });

  return {
    getConstructCount: () => constructCount,
    getDisconnectCount: () => disconnectCount,
    getVisibilityListenerCount: () => visibilityListeners.size,
    setDark(dark: boolean) {
      fakeDocument.documentElement.classList.toggle("dark", dark);
      for (const trigger of observerCallbacks) {
        trigger();
      }
    },
    setHidden(nextHidden: boolean) {
      hidden = nextHidden;
      for (const listener of visibilityListeners) {
        listener();
      }
    },
    restore() {
      if (originalObserverDescriptor) {
        Object.defineProperty(
          globalThis,
          "MutationObserver",
          originalObserverDescriptor,
        );
      } else {
        Reflect.deleteProperty(globalThis, "MutationObserver");
      }
      if (originalDocumentDescriptor) {
        Object.defineProperty(
          globalThis,
          "document",
          originalDocumentDescriptor,
        );
      } else {
        Reflect.deleteProperty(globalThis, "document");
      }
    },
  };
}

afterEach(() => {
  resetTestTransports();
  appToast.dismissAll();
});

describe("shared theme MutationObserver singleton", () => {
  test("constructs exactly 1 MutationObserver across 10 consumers, broadcasts updates, and disconnects once on final unmount", () => {
    const dom = installFakeDomGlobals(false);
    const unsubscribes: Array<() => void> = [];
    const seenModes: ResolvedThemeMode[][] = [];

    try {
      // 8 direct theme subscribers (same subscription primitive used by `useResolvedThemeMode` + `useDiffWorkerPool`).
      for (let index = 0; index < 8; index += 1) {
        const log: ResolvedThemeMode[] = [];
        seenModes.push(log);
        unsubscribes.push(
          subscribeResolvedThemeMode(() => {
            log.push(readDocumentThemeMode());
          }),
        );
      }

      // 2 terminal theme consumers sharing the exact same singleton observer.
      for (let index = 0; index < 2; index += 1) {
        const log: ResolvedThemeMode[] = [];
        seenModes.push(log);
        unsubscribes.push(
          observeTerminalTheme(
            () => {
              log.push(readDocumentThemeMode());
            },
            { readTheme: () => ({}) },
          ),
        );
      }

      // Rendering `useResolvedThemeMode`, `WorkspaceFileIcon`, and `MarkdownContent` reuses the single observer.
      expect(renderToStaticMarkup(createElement(ThemeProbe))).toBe(
        "<span>light</span>",
      );
      expect(
        renderToStaticMarkup(
          createElement(WorkspaceFileIcon, { name: "app.ts", kind: "file" }),
        ),
      ).toContain("svg");
      expect(
        renderToStaticMarkup(
          createElement(MarkdownContent, { content: "Hello **world**" }),
        ),
      ).toContain("world");

      expect(dom.getConstructCount()).toBe(1);
      expect(dom.getDisconnectCount()).toBe(0);

      dom.setDark(true);
      expect(renderToStaticMarkup(createElement(ThemeProbe))).toBe(
        "<span>dark</span>",
      );
      dom.setDark(false);

      for (const log of seenModes) {
        expect(log).toEqual(["dark", "light"]);
      }

      // Unsubscribing the first 9 consumers must keep the singleton observer alive.
      for (let index = 0; index < 9; index += 1) {
        unsubscribes[index]?.();
      }
      expect(dom.getDisconnectCount()).toBe(0);

      // Unsubscribing the 10th and final consumer disconnects the observer once.
      unsubscribes[9]?.();
      expect(dom.getDisconnectCount()).toBe(1);
    } finally {
      for (const unsub of unsubscribes) {
        unsub();
      }
      dom.restore();
    }
  });
});

describe("material file icon static URL resolution", () => {
  beforeAll(async () => {
    await ensureMaterialIconsLoaded();
  });

  test("resolves deterministic /material-icons/ URLs synchronously without stale carry-over", () => {
    const tsKey = resolveMaterialIconKey({
      name: "app.ts",
      kind: "file",
      themeMode: "dark",
    });
    const rsKey = resolveMaterialIconKey({
      name: "lib.rs",
      kind: "file",
      themeMode: "dark",
    });
    const tsSvg = resolveMaterialIconSvgFile(tsKey);
    const rsSvg = resolveMaterialIconSvgFile(rsKey);
    expect(tsSvg).toBe("typescript.svg");
    expect(rsSvg).toBe("rust.svg");

    const tsUrl = resolveMaterialIconUrl({
      name: "app.ts",
      kind: "file",
      themeMode: "dark",
    });
    const rsUrl = resolveMaterialIconUrl({
      name: "lib.rs",
      kind: "file",
      themeMode: "dark",
    });
    expect(tsUrl).toBe("/material-icons/typescript.svg");
    expect(rsUrl).toBe("/material-icons/rust.svg");

    const expandedSrcUrl = resolveMaterialIconUrl({
      name: "src",
      kind: "directory",
      expanded: true,
      themeMode: "light",
    });
    const collapsedSrcUrl = resolveMaterialIconUrl({
      name: "src",
      kind: "directory",
      expanded: false,
      themeMode: "light",
    });
    expect(expandedSrcUrl).toMatch(/^\/material-icons\/.+\.svg$/);
    expect(collapsedSrcUrl).toMatch(/^\/material-icons\/.+\.svg$/);
    expect(expandedSrcUrl).not.toBe(collapsedSrcUrl);
    expect(expandedSrcUrl).not.toBe(tsUrl);

    const html = renderToStaticMarkup(
      createElement(WorkspaceFileIcon, { name: "app.ts", kind: "file" }),
    );
    expect(html).toContain("<img");
    expect(html).toContain('src="/material-icons/typescript.svg"');
  });
});

describe("KaTeX lazy math detection", () => {
  test("marks prose, currency ranges, env vars, and code spans as math-free while detecting real math", () => {
    expect(normalizeMarkdownMath("Plain prose paragraph").hasMath).toBe(false);
    expect(
      normalizeMarkdownMath("Budget is $5-$10 or $5 and $10").hasMath,
    ).toBe(false);
    expect(normalizeMarkdownMath("Paths: $HOME/$PATH").hasMath).toBe(false);
    expect(normalizeMarkdownMath("Inline code `$x + 1$`").hasMath).toBe(false);
    expect(normalizeMarkdownMath("```tex\n$$\\sum_i x_i$$\n```").hasMath).toBe(
      false,
    );

    expect(
      normalizeMarkdownMath("Euler identity $e^{i\\pi} + 1 = 0$").hasMath,
    ).toBe(true);
    expect(normalizeMarkdownMath("$$\n\\sum_{i=1}^n i\n$$").hasMath).toBe(true);
  });
});

describe("LiveElapsedCounter visibility throttling", () => {
  test("pauses 1s timer while document is hidden and immediately resyncs elapsed duration when visible again", () => {
    const dom = installFakeDomGlobals(false);
    let nowMs = 10_000;
    const nowSpy = spyOn(Date, "now").mockImplementation(() => nowMs);

    const activeTimers = new Map<number, () => void>();
    let nextTimerId = 1;
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;

    Reflect.set(globalThis, "setInterval", (callback: () => void) => {
      const id = nextTimerId++;
      activeTimers.set(id, callback);
      return id;
    });
    Reflect.set(globalThis, "clearInterval", (id: number) => {
      activeTimers.delete(id);
    });

    const labels: string[] = [];
    let dispose: (() => void) | null = null;
    try {
      dispose = startLiveElapsedTicker(10_000, (label) => {
        labels.push(label);
      });
      expect(labels).toEqual(["0s"]);
      expect(activeTimers.size).toBe(1);

      nowMs = 12_000;
      for (const tick of activeTimers.values()) {
        tick();
      }
      expect(labels).toEqual(["0s", "2s"]);

      // Hiding the document must stop the interval so no background ticks run.
      dom.setHidden(true);
      expect(activeTimers.size).toBe(0);

      nowMs = 27_000;
      for (const tick of activeTimers.values()) {
        tick();
      }
      expect(labels).toEqual(["0s", "2s"]);

      // Returning to visibility must immediately sync to 17s and re-arm the 1s timer.
      dom.setHidden(false);
      expect(labels).toEqual(["0s", "2s", "17s"]);
      expect(activeTimers.size).toBe(1);

      dispose();
      dispose = null;
      expect(activeTimers.size).toBe(0);
      expect(dom.getVisibilityListenerCount()).toBe(0);
    } finally {
      dispose?.();
      nowSpy.mockRestore();
      Reflect.set(globalThis, "setInterval", originalSetInterval);
      Reflect.set(globalThis, "clearInterval", originalClearInterval);
      dom.restore();
    }
  });
});

describe("CommandFailure errorId propagation and stream sync i18n", () => {
  test("preserves CommandFailure errorId across UsageStatsSection, useProviderInstances, and TerminalViewportController", async () => {
    const usageFailure = createCommandFailure(
      "connection_unavailable",
      "Usage database busy",
      "PAMU-USAGE-72",
    );
    const usageText = resolveUsageErrorMessage(usageFailure, "fallback");
    expect(usageText).toContain("PAMU-USAGE-72");
    expect(usageText).not.toBe("fallback");

    const claudeInstance = createDefaultBuiltinInstances().claude;
    if (!claudeInstance) {
      throw new Error("Expected builtin claude instance");
    }
    const probeFailure = createCommandFailure(
      "provider_auth_failed",
      "Probe timed out",
      "PAMU-PROBE-72",
    );
    const instanceState = buildProviderInstanceState({
      instance: claudeInstance,
      query: { error: probeFailure, isFetching: false },
      providerBaselines: {},
      defaultProviderInstanceId: claudeInstance.id,
    });
    expect(instanceState.readiness.errorReason).toContain("PAMU-PROBE-72");

    const capture = createToastCapture();
    try {
      installTestTransports({
        shell: {
          pickProviderExecutable: async () => {
            throw createCommandFailure(
              "invalid_path",
              "Dialog rejected",
              "PAMU-EXEC-72",
            );
          },
          pickWorkspaceDirectory: async () => {
            throw createCommandFailure(
              "invalid_path",
              "Directory picker rejected",
              "PAMU-DIR-72",
            );
          },
          openProviderDocs: async () => {
            throw createCommandFailure(
              "connection_unavailable",
              "Browser launch failed",
              "PAMU-DOCS-72",
            );
          },
        },
        agent: {
          attachTerminal: async () => {
            throw createCommandFailure(
              "unexpected_session",
              "PTY attach rejected",
              "PAMU-TERM-72",
            );
          },
        },
      });

      expect(await browseProviderExecutable()).toBeNull();
      expect(await browseProviderDirectory()).toBeNull();
      await openProviderDocsWithToast("claude");

      const errorIds = capture.toasts.map(
        (toast) => toast.data?.failureEnvelope?.errorId,
      );
      expect(errorIds).toEqual(["PAMU-EXEC-72", "PAMU-DIR-72", "PAMU-DOCS-72"]);

      let capturedTerminalError: string | undefined;
      const controller = new TerminalViewportController({
        term: {
          write: () => {},
          reset: () => {},
          clear: () => {},
          focus: () => {},
          hasSelection: () => false,
          getSelection: () => "",
          clearSelection: () => {},
          onData: () => ({ dispose: () => {} }),
        },
        onConnectionStateChange: (state, detail) => {
          if (state === "error") {
            capturedTerminalError = detail?.errorMessage;
          }
        },
      });
      await controller.attach("term-1");
      expect(capturedTerminalError).toContain("PAMU-TERM-72");
      await controller.dispose();
    } finally {
      capture.dispose();
    }
  });

  test("localizes stream synchronization stalled error in both zh-CN and en-US", () => {
    const zh = String(i18n.t("errors.streamSyncStalled", { lng: "zh-CN" }));
    const en = String(i18n.t("errors.streamSyncStalled", { lng: "en-US" }));
    expect(zh.length).toBeGreaterThan(0);
    expect(en.length).toBeGreaterThan(0);
    expect(zh).not.toBe("errors.streamSyncStalled");
    expect(en).not.toBe("errors.streamSyncStalled");
    expect(zh).not.toBe(en);
  });
});
