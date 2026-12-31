/**
 * Reusable IME composition grace-window guard for Enter-to-submit controls.
 * Prevents trailing Enter keydowns immediately after CJK composition commit across
 * WebView2, WKWebView, and WebKitGTK from accidentally submitting drafts.
 */

import { isImeComposing } from "./shortcuts";

/** Post-composition grace window (ms) during which Enter submission stays blocked. */
export const IME_POST_COMPOSITION_GRACE_MS = 50;

export interface ImeCompositionGuard {
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  isComposing: () => boolean;
  isComposingOrRecentlyEnded: () => boolean;
  reset: () => void;
}

// Creates a stateful IME composition guard with a 50ms post-composition grace period.
export function createImeCompositionGuard(
  now: () => number = Date.now,
): ImeCompositionGuard {
  let composing = false;
  let lastCompositionEndAt = Number.NEGATIVE_INFINITY;

  return {
    onCompositionStart() {
      composing = true;
    },
    onCompositionEnd() {
      composing = false;
      lastCompositionEndAt = now();
    },
    isComposing() {
      return composing;
    },
    isComposingOrRecentlyEnded() {
      if (composing) return true;
      return now() - lastCompositionEndAt < IME_POST_COMPOSITION_GRACE_MS;
    },
    reset() {
      composing = false;
      lastCompositionEndAt = Number.NEGATIVE_INFINITY;
    },
  };
}

// Returns whether an Enter keydown should be blocked due to active/recent IME composition or auto-repeat.
export function isSubmitEnterBlocked(
  event: Pick<KeyboardEvent, "isComposing" | "keyCode" | "key" | "repeat">,
  guard: Pick<ImeCompositionGuard, "isComposingOrRecentlyEnded">,
): boolean {
  return (
    isImeComposing(event) ||
    guard.isComposingOrRecentlyEnded() ||
    Boolean(event.repeat)
  );
}

// Returns true when an event occurs during active/recent IME composition, stopping Escape/Process propagation.
export function shouldSuppressImeKeyEvent(
  event: {
    key: string;
    keyCode?: number;
    nativeEvent?: { isComposing?: boolean; keyCode?: number; key: string };
    isComposing?: boolean;
    stopPropagation: () => void;
  },
  imeGuard?: Pick<ImeCompositionGuard, "isComposingOrRecentlyEnded">,
): boolean {
  const composing =
    isImeComposing({
      key: event.nativeEvent?.key ?? event.key,
      isComposing: event.nativeEvent?.isComposing ?? event.isComposing ?? false,
      keyCode: event.nativeEvent?.keyCode ?? event.keyCode ?? 0,
    }) || Boolean(imeGuard?.isComposingOrRecentlyEnded());
  if (!composing) return false;
  if (event.key === "Escape" || event.key === "Process") {
    event.stopPropagation();
  }
  return true;
}

// Clears search input on non-composing unmodified Escape while suppressing Escape during active/recent IME composition.
export function handleImeSafeSearchEscape(
  event: {
    key: string;
    keyCode?: number;
    defaultPrevented?: boolean;
    altKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
    nativeEvent?: { isComposing?: boolean };
    isComposing?: boolean;
    preventDefault: () => void;
    stopPropagation: () => void;
  },
  query: string,
  onClear: () => void,
  imeGuard?: Pick<ImeCompositionGuard, "isComposingOrRecentlyEnded">,
): void {
  const composing =
    isImeComposing({
      key: event.key,
      isComposing: event.nativeEvent?.isComposing ?? event.isComposing ?? false,
      keyCode: event.keyCode ?? 0,
    }) || Boolean(imeGuard?.isComposingOrRecentlyEnded());
  if (composing) {
    if (event.key === "Escape" || event.key === "Process") {
      event.stopPropagation();
    }
    return;
  }
  if (
    event.key === "Escape" &&
    !event.defaultPrevented &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    query.length > 0
  ) {
    event.preventDefault();
    event.stopPropagation();
    onClear();
  }
}
