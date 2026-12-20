/**
 * Reusable animated open/close controller for horizontal or vertical `react-resizable-panels` panes.
 * Applies temporary 200ms flex-grow transitions solely during programmatic open/close toggles while
 * locking inner content width to prevent transient text reflow and keeping pointer drags un-animated.
 */

import { useEffect, useRef, useState } from "react";
import type { PanelImperativeHandle } from "react-resizable-panels";
import { prefersReducedMotion } from "./SmoothCollapsible";

export interface AnimatedResizablePanelOptions {
  open: boolean;
  expandedSize: string;
  orientation?: "horizontal" | "vertical";
  animate?: boolean;
}

const TRANSITION_CLASSES = [
  "transition-[flex-grow]",
  "duration-200",
  "ease-out",
  "motion-reduce:transition-none",
];

// Attaches temporary flex-grow transition classes and removes them once the CSS transition settles.
function startPanelFlexTransition(element: HTMLElement, onSettled: () => void) {
  let active = true;
  let frame = 0;
  let fallbackTimer: number | null = null;
  element.classList.add(...TRANSITION_CLASSES);
  const dispose = () => {
    if (!active) return;
    active = false;
    window.cancelAnimationFrame(frame);
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    element.classList.remove(...TRANSITION_CLASSES);
    element.style.removeProperty("--pamu-pane-locked-width");
    element.style.removeProperty("--pamu-pane-locked-height");
    onSettled();
  };
  return {
    dispose,
    settle() {
      frame = window.requestAnimationFrame(() => {
        const transitions =
          typeof element.getAnimations === "function"
            ? element
                .getAnimations()
                .filter(
                  (animation) =>
                    typeof CSSTransition !== "undefined" &&
                    animation instanceof CSSTransition &&
                    animation.transitionProperty === "flex-grow",
                )
            : [];
        if (transitions.length === 0) {
          fallbackTimer = window.setTimeout(dispose, 220);
          return;
        }
        void Promise.allSettled(
          transitions.map((animation) => animation.finished),
        ).then(dispose);
      });
    },
  };
}

// Coordinates smooth 200ms expand/collapse transitions for a collapsible ResizablePanel.
export function useAnimatedResizablePanel({
  open,
  expandedSize,
  orientation = "horizontal",
  animate = true,
}: AnimatedResizablePanelOptions) {
  const panelRef = useRef<PanelImperativeHandle | null>(null);
  const elementRef = useRef<HTMLDivElement | null>(null);
  const expandedSizeRef = useRef(expandedSize);
  const animateRef = useRef(animate);
  const mountedRef = useRef(false);
  const [isAnimating, setIsAnimating] = useState(false);

  useEffect(() => {
    expandedSizeRef.current = expandedSize;
  }, [expandedSize]);

  useEffect(() => {
    animateRef.current = animate;
  }, [animate]);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const isInitial = !mountedRef.current;
    mountedRef.current = true;

    const element = elementRef.current;
    const shouldAnimate =
      !isInitial &&
      animateRef.current &&
      Boolean(element) &&
      !prefersReducedMotion();
    if (shouldAnimate) {
      setIsAnimating(true);
    }
    const lockAxis = (targetPct: number) => {
      const parent = element?.parentElement;
      if (!element || !parent || targetPct <= 0) return;
      const panels = Array.from(
        parent.querySelectorAll<HTMLElement>(":scope > [data-panel]"),
      );
      if (orientation === "horizontal") {
        const groupWidth = panels.reduce(
          (sum, node) => sum + node.offsetWidth,
          0,
        );
        if (groupWidth > 0) {
          element.style.setProperty(
            "--pamu-pane-locked-width",
            `${Math.round((groupWidth * targetPct) / 100)}px`,
          );
        }
      } else {
        const groupHeight = panels.reduce(
          (sum, node) => sum + node.offsetHeight,
          0,
        );
        if (groupHeight > 0) {
          element.style.setProperty(
            "--pamu-pane-locked-height",
            `${Math.round((groupHeight * targetPct) / 100)}px`,
          );
        }
      }
    };

    if (shouldAnimate && open) {
      const parsedPct = Number.parseFloat(expandedSizeRef.current);
      if (Number.isFinite(parsedPct) && parsedPct > 0) {
        lockAxis(parsedPct);
      }
    }

    const transition =
      shouldAnimate && element
        ? startPanelFlexTransition(element, () => setIsAnimating(false))
        : null;

    const rafId = window.requestAnimationFrame(() => {
      const prevPct = panel.getSize().asPercentage;
      if (open) {
        panel.resize(expandedSizeRef.current);
      } else {
        panel.collapse();
      }
      if (transition && element) {
        const targetPct = open ? panel.getSize().asPercentage : prevPct;
        lockAxis(targetPct);
        transition.settle();
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      transition?.dispose();
    };
  }, [open, orientation]);

  return { panelRef, elementRef, isAnimating };
}
