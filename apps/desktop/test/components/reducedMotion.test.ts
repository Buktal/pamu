/**
 * Unit tests verifying `prefersReducedMotion`, `subscribeReducedMotion`, and static
 * CSS reduced-motion coverage in `apps/desktop/ui/motion.css`.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  prefersReducedMotion,
  subscribeReducedMotion,
} from "@/components/motion";
import { startPanelFlexTransition } from "@/components/motion/useAnimatedResizablePanel";

function installFakeMatchMedia(initialMatches: boolean) {
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "window",
  );
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  let matches = initialMatches;

  const query = {
    get matches() {
      return matches;
    },
    media: "(prefers-reduced-motion: reduce)",
    addEventListener(
      type: string,
      listener: (event: MediaQueryListEvent) => void,
    ) {
      if (type === "change") listeners.add(listener);
    },
    removeEventListener(
      type: string,
      listener: (event: MediaQueryListEvent) => void,
    ) {
      if (type === "change") listeners.delete(listener);
    },
  };

  Object.defineProperty(globalThis, "window", {
    value: { matchMedia: () => query },
    configurable: true,
    writable: true,
  });

  return {
    getListenerCount: () => listeners.size,
    emitChange(next: boolean) {
      matches = next;
      const event = { matches: next } as MediaQueryListEvent;
      for (const listener of listeners) listener(event);
    },
    restore() {
      if (originalWindowDescriptor) {
        Object.defineProperty(globalThis, "window", originalWindowDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
    },
  };
}

describe("reduced motion preferences and CSS safeguards", () => {
  test("reads initial reduced-motion state, forwards change events, and unsubscribes cleanly", () => {
    const media = installFakeMatchMedia(false);
    const seen: boolean[] = [];
    try {
      expect(prefersReducedMotion()).toBe(false);
      const unsubscribe = subscribeReducedMotion((reduced) => {
        seen.push(reduced);
      });
      expect(media.getListenerCount()).toBe(1);

      media.emitChange(true);
      expect(prefersReducedMotion()).toBe(true);
      media.emitChange(false);
      expect(prefersReducedMotion()).toBe(false);
      expect(seen).toEqual([true, false]);

      unsubscribe();
      expect(media.getListenerCount()).toBe(0);
    } finally {
      media.restore();
    }

    const reducedMedia = installFakeMatchMedia(true);
    try {
      expect(prefersReducedMotion()).toBe(true);
    } finally {
      reducedMedia.restore();
    }
  });

  test("motion.css neutralizes continuous animations and transitions without !important", () => {
    const cssPath = resolve(import.meta.dir, "../../ui/motion.css");
    const css = readFileSync(cssPath, "utf8");
    const marker = "@media (prefers-reduced-motion: reduce)";
    const blockStart = css.indexOf(marker);
    expect(blockStart).toBeGreaterThan(-1);
    const reducedBlock = css.slice(blockStart);

    expect(css).not.toContain("!important");
    expect(reducedBlock).toContain("animation-delay: 0ms;");
    expect(reducedBlock).toContain("transition-delay: 0ms;");
    expect(reducedBlock).toContain(".pamu-scroll-to-bottom-streaming::after");
    expect(reducedBlock).toContain(".animate-spin");
    expect(reducedBlock).toContain(".animate-pulse");
    expect(reducedBlock).toContain("[data-pamu-reveal]");
    expect(reducedBlock).toContain("[data-pamu-reveal-marker]::marker");
    expect(reducedBlock).toContain(".pamu-toast-root");
    expect(reducedBlock).toContain(".pamu-effort-slider-thumb");
    expect(reducedBlock).toContain(".pamu-effort-slider-fill");
    expect(reducedBlock).toContain(".pamu-agent-face-eyes");
    expect(reducedBlock).toContain(".xterm .xterm-cursor-blink");
    expect(reducedBlock).toContain(
      ".xterm .xterm-scrollable-element > .visible",
    );
    expect(reducedBlock).toContain(
      ".xterm .xterm-scrollable-element > .invisible.fade",
    );
  });

  test("startPanelFlexTransition animates all sibling [data-panel] nodes in sync and cleans them up on dispose", () => {
    const originalWindowDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "window",
    );
    const makePanel = () => {
      const classes = new Set<string>();
      const styles = new Map<string, string>();
      const panel = {
        classes,
        styles,
        parentElement: null as {
          querySelectorAll: (selector: string) => ArrayLike<unknown>;
        } | null,
        classList: {
          add: (...items: string[]) => {
            for (const item of items) classes.add(item);
          },
          remove: (...items: string[]) => {
            for (const item of items) classes.delete(item);
          },
        },
        style: {
          setProperty: (key: string, value: string) => styles.set(key, value),
          removeProperty: (key: string) => {
            const prev = styles.get(key) ?? "";
            styles.delete(key);
            return prev;
          },
        },
        getAnimations: () => [],
      };
      return panel;
    };

    const mainPanel = makePanel();
    const sidePanel = makePanel();
    sidePanel.parentElement = {
      querySelectorAll: (selector: string) =>
        selector === ":scope > [data-panel]" ? [mainPanel, sidePanel] : [],
    };

    let settledCount = 0;
    const clearedTimeouts: number[] = [];
    Object.defineProperty(globalThis, "window", {
      value: {
        requestAnimationFrame: (cb: FrameRequestCallback) => {
          cb(0);
          return 1;
        },
        cancelAnimationFrame: () => {},
        setTimeout: (_cb: () => void) => 42,
        clearTimeout: (id: number) => {
          clearedTimeouts.push(id);
        },
      },
      configurable: true,
      writable: true,
    });

    try {
      sidePanel.style.setProperty("--pamu-pane-locked-width", "360px");
      const transition = startPanelFlexTransition(sidePanel, () => {
        settledCount += 1;
      });

      for (const expectedClass of [
        "transition-[flex-grow]",
        "duration-200",
        "ease-out",
        "motion-reduce:transition-none",
      ]) {
        expect(mainPanel.classes.has(expectedClass)).toBe(true);
        expect(sidePanel.classes.has(expectedClass)).toBe(true);
      }

      transition.settle();
      transition.dispose();

      expect(mainPanel.classes.size).toBe(0);
      expect(sidePanel.classes.size).toBe(0);
      expect(sidePanel.styles.has("--pamu-pane-locked-width")).toBe(false);
      expect(clearedTimeouts).toEqual([42]);
      expect(settledCount).toBe(1);
    } finally {
      if (originalWindowDescriptor) {
        Object.defineProperty(globalThis, "window", originalWindowDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
    }
  });
});
