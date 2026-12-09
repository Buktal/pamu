/**
 * Unit tests for `useNoticeStore`:
 * self-managed 5-second auto-dismiss timer, timer cancellation on overwrite/manual dismiss,
 * mutual exclusion of errorKey vs errorMessage, and `setErrorFromUnknown` formatting.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { NOTICE_AUTO_DISMISS_MS, useNoticeStore } from "@/state";

afterEach(() => {
  useNoticeStore.getState().reset();
});

describe("useNoticeStore", () => {
  test("auto-dismisses transient notice after 5 seconds and cancels stale timers on overwrite or manual dismiss", () => {
    const scheduled: Array<{
      id: number;
      fn: () => void;
      delay: number;
      cleared: boolean;
    }> = [];
    let nextId = 1;

    const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      delay?: number,
    ) => {
      const entry = {
        id: nextId++,
        fn,
        delay: delay ?? 0,
        cleared: false,
      };
      scheduled.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    const clearTimeoutSpy = spyOn(
      globalThis,
      "clearTimeout",
    ).mockImplementation(((id: ReturnType<typeof setTimeout>) => {
      const found = scheduled.find((item) => item.id === Number(id));
      if (found) found.cleared = true;
    }) as typeof clearTimeout);

    try {
      useNoticeStore.getState().setNoticeMessage("Saved workspace");
      expect(useNoticeStore.getState().noticeMessage).toBe("Saved workspace");
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]?.delay).toBe(NOTICE_AUTO_DISMISS_MS);

      // Overwriting notice cancels the first timer and arms a fresh timer.
      useNoticeStore.getState().setNoticeMessage("Copied path");
      expect(scheduled[0]?.cleared).toBe(true);
      expect(scheduled).toHaveLength(2);
      expect(scheduled[1]?.cleared).toBe(false);

      // Stale callback from the first notice does not dismiss the newer notice.
      scheduled[0]?.fn();
      expect(useNoticeStore.getState().noticeMessage).toBe("Copied path");

      // Active timer firing dismisses the current notice.
      scheduled[1]?.fn();
      expect(useNoticeStore.getState().noticeMessage).toBeNull();

      // Manual dismiss cancels the pending timer cleanly.
      useNoticeStore.getState().setNoticeMessage("Export complete");
      expect(scheduled).toHaveLength(3);
      useNoticeStore.getState().dismissNotice();
      expect(scheduled[2]?.cleared).toBe(true);
      expect(useNoticeStore.getState().noticeMessage).toBeNull();
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  test("extracts error messages via setErrorFromUnknown and keeps errorKey/errorMessage mutually exclusive", () => {
    useNoticeStore
      .getState()
      .setErrorFromUnknown(new Error("Disk full"), "errors.saveSettingsFailed");
    expect(useNoticeStore.getState().errorMessage).toBe("Disk full");
    expect(useNoticeStore.getState().errorKey).toBeNull();

    useNoticeStore
      .getState()
      .setErrorFromUnknown(null, "errors.saveSettingsFailed");
    expect(useNoticeStore.getState().errorMessage).toBeNull();
    expect(useNoticeStore.getState().errorKey).toBe(
      "errors.saveSettingsFailed",
    );

    useNoticeStore.getState().dismissError();
    expect(useNoticeStore.getState().errorKey).toBeNull();
    expect(useNoticeStore.getState().errorMessage).toBeNull();
  });
});
