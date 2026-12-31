/**
 * Restores keyboard focus into the newly active Full-View overlay pane, main conversation sheet,
 * Split-view Full-View toggle, or side-pane toggle when Full-View mode toggles hide the focused subtree.
 */
import { type RefObject, useEffect, useRef } from "react";

const INTERACTIVE_FALLBACK_SELECTOR =
  'button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), [tabindex="0"]';

// Returns whether a candidate focus target is enabled and outside inert/hidden subtrees.
function isVisibleInteractiveTarget(el: HTMLElement): boolean {
  if (el.hasAttribute("disabled")) return false;
  return !el.closest(
    "[inert], [aria-hidden='true'], [hidden], .pointer-events-none",
  );
}

// Focuses a top-level document element when it exists and is enabled/visible.
function focusDocumentTarget(selector: string): boolean {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el || !isVisibleInteractiveTarget(el)) return false;
  el.focus();
  return true;
}

// Restores focus inside `container` preferring `selector` over the first visible interactive element.
function focusPreferredOrFirst(
  container: HTMLDivElement | null,
  selector?: string | null,
): boolean {
  if (!container) return false;
  if (selector) {
    const preferred = container.querySelector<HTMLElement>(selector);
    if (preferred && isVisibleInteractiveTarget(preferred)) {
      preferred.focus();
      return true;
    }
  }
  const candidates = container.querySelectorAll<HTMLElement>(
    INTERACTIVE_FALLBACK_SELECTOR,
  );
  for (const candidate of candidates) {
    if (isVisibleInteractiveTarget(candidate)) {
      candidate.focus();
      return true;
    }
  }
  return false;
}

export function useFullViewFocusRestore(params: {
  showFullViewOverlay: boolean;
  showFullViewConversation: boolean;
  showRightSidePane?: boolean;
  mainSheetWrapRef: RefObject<HTMLDivElement | null>;
  sidePaneWrapRef: RefObject<HTMLDivElement | null>;
}) {
  const {
    showFullViewOverlay,
    showFullViewConversation,
    showRightSidePane = true,
    mainSheetWrapRef,
    sidePaneWrapRef,
  } = params;
  const prevOverlayRef = useRef(showFullViewOverlay);
  const prevFullConvRef = useRef(showFullViewConversation);

  useEffect(() => {
    const enteringOverlay = showFullViewOverlay && !prevOverlayRef.current;
    const enteringFullConv =
      showFullViewConversation && !prevFullConvRef.current;
    const exitingOverlay = !showFullViewOverlay && prevOverlayRef.current;
    const exitingFullConv =
      !showFullViewConversation && prevFullConvRef.current;
    prevOverlayRef.current = showFullViewOverlay;
    prevFullConvRef.current = showFullViewConversation;
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    if (
      enteringOverlay &&
      (!active ||
        active === document.body ||
        mainSheetWrapRef.current?.contains(active))
    ) {
      focusPreferredOrFirst(
        sidePaneWrapRef.current,
        '[data-testid="side-pane-return-to-conversation"]',
      );
    } else if (
      enteringFullConv &&
      (!active ||
        active === document.body ||
        sidePaneWrapRef.current?.contains(active))
    ) {
      focusPreferredOrFirst(
        mainSheetWrapRef.current,
        '[data-testid="shell-return-to-side-pane"]',
      );
    } else if (exitingOverlay || exitingFullConv) {
      const testId =
        active instanceof HTMLElement
          ? active.getAttribute("data-testid")
          : null;
      const focusLost =
        !active ||
        active === document.body ||
        !document.documentElement.contains(active) ||
        testId === "side-pane-return-to-conversation" ||
        testId === "shell-return-to-side-pane";
      if (!focusLost) return;
      const restoreSidePaneToggle = () => {
        if (focusDocumentTarget('[data-testid="titlebar-toggle-side-pane"]')) {
          return;
        }
        focusPreferredOrFirst(mainSheetWrapRef.current, null);
      };
      if (showRightSidePane) {
        if (
          !focusPreferredOrFirst(
            sidePaneWrapRef.current,
            '[data-testid="side-pane-full-view-toggle"]',
          )
        ) {
          restoreSidePaneToggle();
        }
      } else {
        restoreSidePaneToggle();
      }
    }
  }, [
    showFullViewOverlay,
    showFullViewConversation,
    showRightSidePane,
    mainSheetWrapRef,
    sidePaneWrapRef,
  ]);
}
