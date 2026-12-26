/**
 * Unit tests for the shared IME post-composition grace guard and Enter-to-submit blocking helper.
 */

import { describe, expect, test } from "bun:test";
import {
  createImeCompositionGuard,
  handleImeSafeSearchEscape,
  IME_POST_COMPOSITION_GRACE_MS,
  isSubmitEnterBlocked,
} from "@/lib/ime";

function enterEvent(
  overrides: Partial<
    Pick<KeyboardEvent, "isComposing" | "keyCode" | "key" | "repeat">
  > = {},
) {
  return {
    isComposing: false,
    keyCode: 13,
    key: "Enter",
    repeat: false,
    ...overrides,
  };
}

describe("IME composition grace guard", () => {
  test("blocks during composition and for 50ms after compositionend", () => {
    let nowMs = 1_000;
    const guard = createImeCompositionGuard(() => nowMs);

    expect(IME_POST_COMPOSITION_GRACE_MS).toBe(50);
    expect(guard.isComposingOrRecentlyEnded()).toBe(false);

    guard.onCompositionStart();
    expect(guard.isComposingOrRecentlyEnded()).toBe(true);
    expect(isSubmitEnterBlocked(enterEvent(), guard)).toBe(true);

    nowMs = 1_200;
    guard.onCompositionEnd();
    expect(guard.isComposingOrRecentlyEnded()).toBe(true);
    expect(isSubmitEnterBlocked(enterEvent(), guard)).toBe(true);

    nowMs = 1_249;
    expect(guard.isComposingOrRecentlyEnded()).toBe(true);

    nowMs = 1_250;
    expect(guard.isComposingOrRecentlyEnded()).toBe(false);
    expect(isSubmitEnterBlocked(enterEvent(), guard)).toBe(false);

    guard.onCompositionStart();
    guard.reset();
    expect(guard.isComposingOrRecentlyEnded()).toBe(false);
  });

  test("blocks isComposing, keyCode 229, Process key, and repeated Enter events", () => {
    const guard = createImeCompositionGuard(() => 10_000);
    expect(isSubmitEnterBlocked(enterEvent({ isComposing: true }), guard)).toBe(
      true,
    );
    expect(isSubmitEnterBlocked(enterEvent({ keyCode: 229 }), guard)).toBe(
      true,
    );
    expect(isSubmitEnterBlocked(enterEvent({ key: "Process" }), guard)).toBe(
      true,
    );
    expect(isSubmitEnterBlocked(enterEvent({ repeat: true }), guard)).toBe(
      true,
    );
    expect(isSubmitEnterBlocked(enterEvent(), guard)).toBe(false);
  });

  test("handleImeSafeSearchEscape clears query only on non-composing unmodified Escape", () => {
    const makeEscape = (overrides: Record<string, unknown> = {}) => {
      let prevented = false;
      let stopped = false;
      return {
        event: {
          key: "Escape",
          keyCode: 27,
          defaultPrevented: false,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          isComposing: false,
          preventDefault: () => {
            prevented = true;
          },
          stopPropagation: () => {
            stopped = true;
          },
          ...overrides,
        },
        state: () => ({ prevented, stopped }),
      };
    };

    let cleared = 0;
    const composing = makeEscape({ isComposing: true });
    handleImeSafeSearchEscape(composing.event, "abc", () => {
      cleared += 1;
    });
    expect(composing.state()).toEqual({ prevented: false, stopped: true });
    expect(cleared).toBe(0);

    const empty = makeEscape();
    handleImeSafeSearchEscape(empty.event, "", () => {
      cleared += 1;
    });
    expect(empty.state()).toEqual({ prevented: false, stopped: false });
    expect(cleared).toBe(0);

    const modified = makeEscape({ ctrlKey: true });
    handleImeSafeSearchEscape(modified.event, "abc", () => {
      cleared += 1;
    });
    expect(modified.state()).toEqual({ prevented: false, stopped: false });
    expect(cleared).toBe(0);

    const plain = makeEscape();
    handleImeSafeSearchEscape(plain.event, "abc", () => {
      cleared += 1;
    });
    expect(plain.state()).toEqual({ prevented: true, stopped: true });
    expect(cleared).toBe(1);
  });
});
