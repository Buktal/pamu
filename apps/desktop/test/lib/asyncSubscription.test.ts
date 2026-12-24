// Unit tests for shared async subscription lifecycle handling, disposal races, and error reporting.
import { describe, expect, spyOn, test } from "bun:test";
import {
  attachAsyncSubscription,
  attachAsyncSubscriptionHandle,
} from "@/lib/asyncSubscription";

// Creates a deferred promise with explicit resolve/reject controls for race tests.
function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("attachAsyncSubscription", () => {
  test("attaches cleanly, preserves active status, and runs cleanup exactly once on dispose", async () => {
    let cleanupCalls = 0;
    let activeDuringAttach = false;

    const handle = attachAsyncSubscriptionHandle(async (isActive) => {
      activeDuringAttach = isActive();
      return () => {
        cleanupCalls += 1;
      };
    });

    await handle.ready;
    expect(activeDuringAttach).toBe(true);
    expect(cleanupCalls).toBe(0);

    handle.dispose();
    handle.dispose();
    expect(cleanupCalls).toBe(1);
  });

  test("disposing before async subscribe resolves invokes returned cleanup immediately and marks inactive", async () => {
    const deferred = createDeferred<() => void>();
    let cleanupCalls = 0;
    let sawActiveAfterDispose = true;

    const handle = attachAsyncSubscriptionHandle(async (isActive) => {
      const cleanup = await deferred.promise;
      sawActiveAfterDispose = isActive();
      return cleanup;
    });

    handle.dispose();
    deferred.resolve(() => {
      cleanupCalls += 1;
    });

    await handle.ready;
    expect(sawActiveAfterDispose).toBe(false);
    expect(cleanupCalls).toBe(1);
  });

  test("reports rejection via custom onError or console.warn only while active", async () => {
    const customErrors: unknown[] = [];
    const activeFailure = new Error("attach failed");
    const activeDispose = attachAsyncSubscription(
      async () => {
        throw activeFailure;
      },
      { onError: (error) => customErrors.push(error) },
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(customErrors).toEqual([activeFailure]);
    activeDispose();

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const defaultFailure = new Error("default attach failed");
      const warnHandle = attachAsyncSubscriptionHandle(async () => {
        throw defaultFailure;
      });
      await warnHandle.ready;
      expect(warnSpy).toHaveBeenCalledTimes(1);

      const deferred = createDeferred<() => void>();
      const disposedHandle = attachAsyncSubscriptionHandle(
        async () => deferred.promise,
        { onError: (error) => customErrors.push(error) },
      );
      disposedHandle.dispose();
      deferred.reject(new Error("late failure"));
      await disposedHandle.ready;

      // Late rejections after dispose must neither invoke onError nor log warnings.
      expect(customErrors).toEqual([activeFailure]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
