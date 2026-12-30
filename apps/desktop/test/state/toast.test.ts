/**
 * Unit tests for `appToast` and `resolveToastDescription`:
 * bounded 16-entry startup buffer queue (at-cap and overflow FIFO drop-oldest),
 * FIFO flush on `mountToastHost()`, immediate dispatch while mounted,
 * localized `CommandFailure` resolution, and `dismissAll()` cleanup.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createToastCapture } from "#test/support/toastCapture";
import { CommandFailure } from "@/agent/errors";
import { resolveToastDescription } from "@/components/AppToaster";
import i18n from "@/i18n";
import {
  appToast,
  MAX_STARTUP_TOAST_QUEUE,
  mountToastHost,
  TOAST_DEFAULT_TIMEOUT_MS,
  TOAST_ERROR_TIMEOUT_MS,
  unmountToastHost,
} from "@/state";

afterEach(async () => {
  unmountToastHost();
  appToast.dismissAll();
  await i18n.changeLanguage("zh-CN");
});

describe("appToast startup buffer and dispatch", () => {
  test("buffers up to MAX_STARTUP_TOAST_QUEUE entries before mount, drops oldest on overflow, and flushes FIFO on mountToastHost", () => {
    const capture = createToastCapture({ mountHost: false });

    try {
      // At-cap check: fill exactly MAX_STARTUP_TOAST_QUEUE entries while unmounted.
      for (let i = 1; i <= MAX_STARTUP_TOAST_QUEUE; i += 1) {
        appToast.info(`msg-${i}`);
      }
      expect(capture.toasts).toHaveLength(0);

      // Overflow check: 4 more entries drop msg-1..msg-4 FIFO.
      for (
        let i = MAX_STARTUP_TOAST_QUEUE + 1;
        i <= MAX_STARTUP_TOAST_QUEUE + 4;
        i += 1
      ) {
        appToast.error(`err-${i}`);
      }
      expect(capture.toasts).toHaveLength(0);

      // Mounting flushes strictly 16 entries in FIFO order: msg-5..msg-16 then err-17..err-20.
      mountToastHost();
      expect(capture.toasts).toHaveLength(MAX_STARTUP_TOAST_QUEUE);
      expect(capture.toasts[0]).toMatchObject({
        description: "msg-5",
        timeout: TOAST_DEFAULT_TIMEOUT_MS,
        type: "info",
      });
      expect(capture.toasts[MAX_STARTUP_TOAST_QUEUE - 1]).toMatchObject({
        description: "err-20",
        timeout: TOAST_ERROR_TIMEOUT_MS,
        type: "error",
      });

      // Subsequent emissions go straight to Base UI without buffering.
      appToast.success("Saved workspace");
      expect(capture.toasts).toHaveLength(MAX_STARTUP_TOAST_QUEUE + 1);
      expect(capture.toasts[capture.toasts.length - 1]).toMatchObject({
        description: "Saved workspace",
        timeout: TOAST_DEFAULT_TIMEOUT_MS,
        type: "success",
      });
    } finally {
      capture.dispose();
    }
  });

  test("extracts errors via errorFromUnknown, resolves localized CommandFailure at render time, and clears via dismissAll", async () => {
    const capture = createToastCapture();
    try {
      appToast.errorFromUnknown(
        new Error("Disk full"),
        "errors.saveSettingsFailed",
      );
      expect(capture.latestError()).toBe("Disk full");
      expect(capture.latestErrorKey()).toBeNull();

      appToast.errorFromUnknown(null, "errors.saveSettingsFailed");
      expect(capture.latestError()).toBeNull();
      expect(capture.latestErrorKey()).toBe("errors.saveSettingsFailed");

      await i18n.changeLanguage("en-US");
      const localized = resolveToastDescription(
        "",
        {
          tone: "error",
          errorKey: "errors.saveSettingsFailed",
          failureEnvelope: {
            code: "disk_full",
            errorId: "123e4567-e89b-12d3-a456-426614174000",
            detail: null,
          },
        },
        (key) => i18n.t(key),
      );
      expect(String(localized)).toContain("disk space");
      expect(String(localized)).toContain(
        "Pamu Error ID: 123e4567-e89b-12d3-a456-426614174000",
      );

      const withDetail = resolveToastDescription(
        "",
        {
          tone: "error",
          errorKey: "errors.saveSettingsFailed",
          failureEnvelope: {
            code: "io_error",
            errorId: "123e4567-e89b-12d3-a456-426614174000",
            detail: "permission denied",
          },
        },
        (key) => i18n.t(key),
      );
      expect(String(withDetail)).toContain("Local file I/O failed");
      expect(String(withDetail)).not.toContain("permission denied");

      const fallback = resolveToastDescription(
        "",
        {
          tone: "error",
          errorKey: "errors.saveSettingsFailed",
        },
        (key) => i18n.t(key),
      );
      expect(fallback).toBe(i18n.t("errors.saveSettingsFailed"));

      // Verify errorFromUnknown extracts a normalized failureEnvelope without keeping raw Error objects.
      appToast.errorFromUnknown(
        new CommandFailure({
          code: "disk_full",
          errorId: "abc-123",
          detail: "Disk full",
        }),
        "errors.saveSettingsFailed",
      );
      expect(
        capture.toasts[capture.toasts.length - 1]?.data?.failureEnvelope,
      ).toEqual({
        code: "disk_full",
        errorId: "abc-123",
        detail: "Disk full",
      });

      appToast.dismissAll();
      expect(capture.toasts).toHaveLength(0);
      expect(capture.latestNotice()).toBeNull();
      expect(capture.latestError()).toBeNull();
      expect(capture.latestErrorKey()).toBeNull();
    } finally {
      capture.dispose();
    }
  });
});
