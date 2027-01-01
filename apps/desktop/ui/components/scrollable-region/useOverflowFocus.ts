/**
 * Overflow-aware keyboard focus hook for scrollable content containers.
 * Observes horizontal and vertical overflow via `ResizeObserver`, coalesces updates per
 * animation frame, skips observation when disabled, and preserves focus across resize
 * or streaming updates so keyboard users never lose focus mid-read.
 */

import {
  type DependencyList,
  type FocusEvent,
  type FocusEventHandler,
  type Ref,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

const OVERFLOW_THRESHOLD_PX = 1;
const EMPTY_DEPS: DependencyList = [];

/** Shared WCAG 2.4.7 inset focus-visible ring class for keyboard-scrollable regions. */
export const SCROLLABLE_REGION_FOCUS_CLASS =
  "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

interface UseOverflowFocusOptions<T extends HTMLElement = HTMLElement> {
  /** Localized accessible region label applied while the container is keyboard-focusable. */
  label: string;
  /** Optional external ref merged with the internal overflow observer ref. */
  ref?: Ref<T>;
  /** Disables overflow observation (for example when line wrapping removes horizontal overflow). */
  disabled?: boolean;
  /** Optional dependencies that trigger re-measurement when content changes without resizing the box. */
  deps?: DependencyList;
  /** Optional focus handler chained with internal focus-retention tracking. */
  onFocus?: FocusEventHandler<T>;
  /** Optional blur handler chained with internal focus-retention tracking. */
  onBlur?: FocusEventHandler<T>;
}

interface OverflowRegionProps<T extends HTMLElement = HTMLElement> {
  tabIndex?: 0;
  role?: "region";
  "aria-label"?: string;
  onFocus: FocusEventHandler<T>;
  onBlur: FocusEventHandler<T>;
}

interface UseOverflowFocusResult<T extends HTMLElement = HTMLElement> {
  ref: (node: T | null) => void;
  isOverflowing: boolean;
  regionProps: OverflowRegionProps<T>;
}

// Assigns a DOM node to either a callback ref or a mutable ref object.
function assignRef<T>(ref: Ref<T> | undefined, node: T | null): void {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(node);
    return;
  }
  ref.current = node;
}

// Returns true when an element overflows horizontally or vertically past the 1px tolerance.
function hasElementOverflow(el: HTMLElement): boolean {
  return (
    el.scrollWidth > el.clientWidth + OVERFLOW_THRESHOLD_PX ||
    el.scrollHeight > el.clientHeight + OVERFLOW_THRESHOLD_PX
  );
}

// Returns true when the given element currently owns document focus.
function isElementFocused(el: HTMLElement): boolean {
  return el.ownerDocument?.activeElement === el;
}

// Observes container overflow and exposes conditional keyboard-focusable region attributes.
export function useOverflowFocus<T extends HTMLElement = HTMLDivElement>({
  label,
  ref: externalRef,
  disabled = false,
  deps = EMPTY_DEPS,
  onFocus,
  onBlur,
}: UseOverflowFocusOptions<T>): UseOverflowFocusResult<T> {
  const elementRef = useRef<T | null>(null);
  const focusedRef = useRef(false);
  const [isFocusable, setIsFocusable] = useState(false);

  const evaluateOverflow = useCallback(() => {
    const el = elementRef.current;
    if (!el) {
      setIsFocusable(false);
      return;
    }
    const holdsFocus = focusedRef.current || isElementFocused(el);
    if (disabled) {
      if (!holdsFocus) setIsFocusable(false);
      return;
    }
    const overflowing = hasElementOverflow(el);
    setIsFocusable((current) => {
      if (overflowing) return true;
      return holdsFocus ? current : false;
    });
  }, [disabled]);

  const mergedRef = useCallback(
    (node: T | null) => {
      elementRef.current = node;
      assignRef(externalRef, node);
    },
    [externalRef],
  );

  useEffect(() => {
    const el = elementRef.current;
    if (!el || disabled) {
      evaluateOverflow();
      return;
    }
    evaluateOverflow();
    if (typeof ResizeObserver === "undefined") return;

    let frameId: number | null = null;
    const scheduleMeasure = () => {
      if (typeof requestAnimationFrame !== "function") {
        evaluateOverflow();
        return;
      }
      if (frameId !== null) return;
      frameId = requestAnimationFrame(() => {
        frameId = null;
        evaluateOverflow();
      });
    };

    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(el);
    if (el.children) {
      for (const child of Array.from(el.children)) {
        observer.observe(child);
      }
    } else if (el.firstElementChild) {
      observer.observe(el.firstElementChild);
    }

    return () => {
      observer.disconnect();
      if (frameId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(frameId);
      }
    };
  }, [disabled, evaluateOverflow, ...deps]);

  const handleFocus = useCallback(
    (event: FocusEvent<T>) => {
      if (event.target === event.currentTarget) {
        focusedRef.current = true;
      }
      onFocus?.(event);
    },
    [onFocus],
  );

  const handleBlur = useCallback(
    (event: FocusEvent<T>) => {
      if (event.target === event.currentTarget) {
        focusedRef.current = false;
        const el = elementRef.current;
        if (!el || disabled || !hasElementOverflow(el)) {
          setIsFocusable(false);
        }
      }
      onBlur?.(event);
    },
    [disabled, onBlur],
  );

  const regionProps: OverflowRegionProps<T> = isFocusable
    ? {
        tabIndex: 0,
        role: "region",
        "aria-label": label,
        onFocus: handleFocus,
        onBlur: handleBlur,
      }
    : {
        onFocus: handleFocus,
        onBlur: handleBlur,
      };

  return {
    ref: mergedRef,
    isOverflowing: isFocusable,
    regionProps,
  };
}
