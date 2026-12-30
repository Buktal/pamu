/**
 * Unit tests for the shared `FloatingSearchBar` component.
 * Verifies `<search>` landmark rendering, slot composition, CJK IME composition blocking
 * on Enter and Escape, `canStep` gating, and `stopEnterPropagation` behavior.
 */

import { describe, expect, test } from "bun:test";
import {
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  FloatingSearchBar,
  type FloatingSearchBarProps,
} from "@/components/floating-search-bar";
import { Input } from "@/components/ui/input";

const NOOP = () => {};

function baseProps(
  overrides: Partial<FloatingSearchBarProps> = {},
): FloatingSearchBarProps {
  return {
    query: "needle",
    focusNonce: 0,
    canStep: true,
    ariaLabel: "Find in view",
    placeholder: "Find...",
    prevLabel: "Previous match",
    nextLabel: "Next match",
    closeLabel: "Close search",
    onQueryChange: NOOP,
    onNext: NOOP,
    onPrev: NOOP,
    onClose: NOOP,
    ...overrides,
  };
}

// Expands function components in a static render pass and locates the first matching element.
function findRenderedElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findRenderedElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  if (typeof el.type === "function") {
    const fn = el.type as (props: Record<string, unknown>) => ReactNode;
    let expanded: ReactNode = null;
    renderToStaticMarkup(
      createElement(() => {
        expanded = fn(el.props);
        return null;
      }),
    );
    return findRenderedElement(expanded, predicate);
  }
  return findRenderedElement(el.props.children as ReactNode, predicate);
}

// Builds a React SyntheticEvent-compatible keyboard event with call counters.
function makeKeyEvent(
  overrides: Partial<{
    key: string;
    shiftKey: boolean;
    isComposing: boolean;
    keyCode: number;
    repeat: boolean;
  }> = {},
) {
  let prevented = 0;
  let stopped = 0;
  const nativeEvent = {
    key: "Enter",
    shiftKey: false,
    isComposing: false,
    keyCode: 13,
    repeat: false,
    ...overrides,
  };
  return {
    event: {
      ...nativeEvent,
      nativeEvent,
      preventDefault: () => {
        prevented += 1;
      },
      stopPropagation: () => {
        stopped += 1;
      },
    },
    get prevented() {
      return prevented;
    },
    get stopped() {
      return stopped;
    },
  };
}

describe("FloatingSearchBar", () => {
  test("renders semantic <search> landmark, test IDs, middle controls, and optional footer", () => {
    const html = renderToStaticMarkup(
      createElement(
        FloatingSearchBar,
        baseProps({
          testIdPrefix: "demo-search",
          inputInvalid: true,
          footer: createElement(
            "div",
            { "data-testid": "demo-footer" },
            "Partial scope",
          ),
        }),
        createElement("span", { "data-testid": "demo-count" }, "1 / 3"),
      ),
    );

    expect(html).toContain("<search");
    expect(html).toContain('data-testid="demo-search-bar"');
    expect(html).toContain('data-testid="demo-search-input"');
    expect(html).toContain('data-testid="demo-search-prev"');
    expect(html).toContain('data-testid="demo-search-next"');
    expect(html).toContain('data-testid="demo-search-close"');
    expect(html).toContain('aria-label="Find in view"');
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('data-testid="demo-count"');
    expect(html).toContain('data-testid="demo-footer"');
    expect(html).toContain("Partial scope");
  });

  test("blocks Enter and Escape during IME composition signals and post-composition grace window", () => {
    let nextCount = 0;
    let prevCount = 0;
    let closeCount = 0;
    const compositionStates: boolean[] = [];

    const tree = createElement(
      FloatingSearchBar,
      baseProps({
        onCompositionChange: (composing) => compositionStates.push(composing),
        onNext: () => {
          nextCount += 1;
        },
        onPrev: () => {
          prevCount += 1;
        },
        onClose: () => {
          closeCount += 1;
        },
      }),
    );

    const inputEl = findRenderedElement(
      tree,
      (el) =>
        (el.type === "input" || el.type === Input) &&
        typeof el.props.onKeyDown === "function",
    );
    expect(inputEl).not.toBeNull();

    const onKeyDown = inputEl?.props.onKeyDown as (e: unknown) => void;
    const onCompositionStart = inputEl?.props.onCompositionStart as () => void;
    const onCompositionEnd = inputEl?.props.onCompositionEnd as (
      e: unknown,
    ) => void;

    const imeSignals = [
      { isComposing: true },
      { keyCode: 229 },
      { key: "Process" },
    ];
    for (const signal of imeSignals) {
      onKeyDown(makeKeyEvent({ key: "Enter", ...signal }).event);
      onKeyDown(makeKeyEvent({ key: "Escape", ...signal }).event);
    }
    expect(nextCount).toBe(0);
    expect(prevCount).toBe(0);
    expect(closeCount).toBe(0);

    // Active composition + immediate post-composition grace window also block Enter/Escape.
    onCompositionStart();
    onKeyDown(makeKeyEvent({ key: "Enter" }).event);
    onKeyDown(makeKeyEvent({ key: "Escape" }).event);
    expect(nextCount).toBe(0);
    expect(closeCount).toBe(0);

    onCompositionEnd({ currentTarget: { value: "中文" } });
    onKeyDown(makeKeyEvent({ key: "Enter" }).event);
    onKeyDown(makeKeyEvent({ key: "Escape" }).event);
    expect(nextCount).toBe(0);
    expect(closeCount).toBe(0);
    expect(compositionStates).toEqual([true, false]);
  });

  test("gates Enter/Shift+Enter and Prev/Next disabled state via canStep", () => {
    let nextCount = 0;
    let prevCount = 0;

    const disabledHtml = renderToStaticMarkup(
      createElement(
        FloatingSearchBar,
        baseProps({ canStep: false, testIdPrefix: "gated" }),
      ),
    );
    expect(disabledHtml).toMatch(
      /data-testid="gated-prev"[^>]*disabled=""|disabled=""[^>]*data-testid="gated-prev"/,
    );
    expect(disabledHtml).toMatch(
      /data-testid="gated-next"[^>]*disabled=""|disabled=""[^>]*data-testid="gated-next"/,
    );

    const gatedTree = createElement(
      FloatingSearchBar,
      baseProps({
        canStep: false,
        onNext: () => {
          nextCount += 1;
        },
        onPrev: () => {
          prevCount += 1;
        },
      }),
    );
    const gatedInput = findRenderedElement(
      gatedTree,
      (el) => el.type === Input && typeof el.props.onKeyDown === "function",
    );
    const gatedKeyDown = gatedInput?.props.onKeyDown as (e: unknown) => void;
    gatedKeyDown(makeKeyEvent({ key: "Enter" }).event);
    gatedKeyDown(makeKeyEvent({ key: "Enter", shiftKey: true }).event);
    expect(nextCount).toBe(0);
    expect(prevCount).toBe(0);

    const activeTree = createElement(
      FloatingSearchBar,
      baseProps({
        canStep: true,
        onNext: () => {
          nextCount += 1;
        },
        onPrev: () => {
          prevCount += 1;
        },
      }),
    );
    const activeInput = findRenderedElement(
      activeTree,
      (el) => el.type === Input && typeof el.props.onKeyDown === "function",
    );
    const activeKeyDown = activeInput?.props.onKeyDown as (e: unknown) => void;
    activeKeyDown(makeKeyEvent({ key: "Enter" }).event);
    activeKeyDown(makeKeyEvent({ key: "Enter", shiftKey: true }).event);
    expect(nextCount).toBe(1);
    expect(prevCount).toBe(1);
  });

  test("honors stopEnterPropagation on Enter while always stopping propagation on Escape", () => {
    let closeCount = 0;

    const stoppingTree = createElement(
      FloatingSearchBar,
      baseProps({
        canStep: false,
        stopEnterPropagation: true,
        onClose: () => {
          closeCount += 1;
        },
      }),
    );
    const stoppingInput = findRenderedElement(
      stoppingTree,
      (el) => el.type === Input && typeof el.props.onKeyDown === "function",
    );
    const stoppingKeyDown = stoppingInput?.props.onKeyDown as (
      e: unknown,
    ) => void;
    const enterWithStop = makeKeyEvent({ key: "Enter" });
    stoppingKeyDown(enterWithStop.event);
    expect(enterWithStop.prevented).toBe(1);
    expect(enterWithStop.stopped).toBe(1);

    const bubblingTree = createElement(
      FloatingSearchBar,
      baseProps({
        canStep: true,
        stopEnterPropagation: false,
        onClose: () => {
          closeCount += 1;
        },
      }),
    );
    const bubblingInput = findRenderedElement(
      bubblingTree,
      (el) => el.type === Input && typeof el.props.onKeyDown === "function",
    );
    const bubblingKeyDown = bubblingInput?.props.onKeyDown as (
      e: unknown,
    ) => void;
    const enterWithoutStop = makeKeyEvent({ key: "Enter" });
    bubblingKeyDown(enterWithoutStop.event);
    expect(enterWithoutStop.prevented).toBe(1);
    expect(enterWithoutStop.stopped).toBe(0);

    const escapeEvent = makeKeyEvent({ key: "Escape" });
    bubblingKeyDown(escapeEvent.event);
    expect(escapeEvent.prevented).toBe(1);
    expect(escapeEvent.stopped).toBe(1);
    expect(closeCount).toBe(1);
  });
});
