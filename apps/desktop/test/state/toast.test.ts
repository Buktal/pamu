/**
 * Unit tests for `appToast` and `resolveToastDescription`:
 * bounded 16-entry startup buffer queue (at-cap and overflow FIFO drop-oldest),
 * FIFO flush on `mountToastHost()`, immediate dispatch while mounted,
 * localized `CommandFailure` resolution, and `dismissAll()` cleanup.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { CommandFailure } from "@/agent/errors";
import { resolveToastDescription } from "@/components/AppToaster";
import i18n from "@/i18n";
import {
  appToast,
  appToastManager,
  getToastSnapshot,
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
    const emitted: Array<{
      description?: unknown;
      timeout?: number;
      type?: string;
    }> = [];
    const addSpy = spyOn(appToastManager, "add").mockImplementation(((options: {
      description?: unknown;
      timeout?: number;
      type?: string;
    }) => {
      emitted.push(options);
      return `toast-${emitted.length}`;
    }) as typeof appToastManager.add);

    try {
      // At-cap check: fill exactly MAX_STARTUP_TOAST_QUEUE entries.
      for (let i = 1; i <= MAX_STARTUP_TOAST_QUEUE; i += 1) {
        appToast.info(`msg-${i}`);
      }
      expect(getToastSnapshot().queuedCount).toBe(MAX_STARTUP_TOAST_QUEUE);
      expect(emitted).toHaveLength(0);

      // Overflow check: 4 more entries drop msg-1..msg-4 FIFO.
      for (
        let i = MAX_STARTUP_TOAST_QUEUE + 1;
        i <= MAX_STARTUP_TOAST_QUEUE + 4;
        i += 1
      ) {
        appToast.error(`err-${i}`);
      }
      expect(getToastSnapshot().queuedCount).toBe(MAX_STARTUP_TOAST_QUEUE);

      // Mounting flushes exactly 16 entries in FIFO order: msg-5..msg-16 then err-17..err-20.
      mountToastHost();
      expect(getToastSnapshot().queuedCount).toBe(0);
      expect(emitted).toHaveLength(MAX_STARTUP_TOAST_QUEUE);
      expect(emitted[0]).toMatchObject({
        description: "msg-5",
        timeout: TOAST_DEFAULT_TIMEOUT_MS,
        type: "info",
      });
      expect(emitted[MAX_STARTUP_TOAST_QUEUE - 1]).toMatchObject({
        description: "err-20",
        timeout: TOAST_ERROR_TIMEOUT_MS,
        type: "error",
      });

      // Subsequent emissions go straight to Base UI without buffering.
      appToast.success("Saved workspace");
      expect(getToastSnapshot().queuedCount).toBe(0);
      expect(emitted).toHaveLength(MAX_STARTUP_TOAST_QUEUE + 1);
      expect(emitted[emitted.length - 1]).toMatchObject({
        description: "Saved workspace",
        timeout: TOAST_DEFAULT_TIMEOUT_MS,
        type: "success",
      });
    } finally {
      addSpy.mockRestore();
    }
  });

  test("extracts errors via errorFromUnknown, resolves localized CommandFailure at render time, and clears via dismissAll", async () => {
    appToast.errorFromUnknown(
      new Error("Disk full"),
      "errors.saveSettingsFailed",
    );
    expect(getToastSnapshot().latestError).toBe("Disk full");
    expect(getToastSnapshot().latestErrorKey).toBeNull();

    appToast.errorFromUnknown(null, "errors.saveSettingsFailed");
    expect(getToastSnapshot().latestError).toBeNull();
    expect(getToastSnapshot().latestErrorKey).toBe("errors.saveSettingsFailed");

    await i18n.changeLanguage("en-US");
    const localized = resolveToastDescription(
      "",
      {
        tone: "error",
        errorKey: "errors.saveSettingsFailed",
        failureEnvelope: {
          code: "disk_full",
          errorId: "123e4567-e89b-12d3-a456-426614174000",
          message: "后端中文兜底",
        },
      },
      (key) => i18n.t(key),
    );
    expect(String(localized)).toContain("disk space");
    expect(String(localized)).toContain(
      "Pamu Error ID: 123e4567-e89b-12d3-a456-426614174000",
    );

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
    const emitted: Array<{ data?: { failureEnvelope?: unknown } }> = [];
    const addSpy = spyOn(appToastManager, "add").mockImplementation(((options: {
      data?: { failureEnvelope?: unknown };
    }) => {
      emitted.push(options);
      return `toast-${emitted.length}`;
    }) as typeof appToastManager.add);
    try {
      mountToastHost();
      appToast.errorFromUnknown(
        new CommandFailure({
          code: "disk_full",
          errorId: "abc-123",
          message: "Disk full",
        }),
        "errors.saveSettingsFailed",
      );
      expect(emitted[emitted.length - 1]?.data?.failureEnvelope).toEqual({
        code: "disk_full",
        errorId: "abc-123",
        message: "Disk full",
      });
    } finally {
      addSpy.mockRestore();
    }

    appToast.dismissAll();
    expect(getToastSnapshot()).toEqual({
      latestNotice: null,
      latestError: null,
      latestErrorKey: null,
      queuedCount: 0,
    });
  });
});
