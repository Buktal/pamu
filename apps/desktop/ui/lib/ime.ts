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
