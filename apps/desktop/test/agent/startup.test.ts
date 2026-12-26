/**
 * Seam unit tests for the startup lifecycle entry `startup.ts`.
 * Drives the real Tauri host detector through the `globalThis.isTauri` marker and verifies the
 * host-environment gate: outside the desktop host no failure listener is registered and no startup
 * command is sent; on the desktop host failure listeners are wired, each failure category is
 * reported once per document, and the main-window-ready notification is sent exactly once.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { UiFailure } from "@pamu/contracts";
import { installFakeTauriBridge } from "#test/support/fakeTauriBridge";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  notifyMainWindowReady,
  reportUiFailure,
  resetUiFailureReporting,
  watchUiFailures,
} from "@/agent/startup";

/** One listener registered by `watchUiFailures` on the fake `window`. */
interface RegisteredListener {
  type: string;
  handler: () => void;
}

/** Globals owned by this suite: the fake `window` and the Tauri host marker read by `isTauri()`. */
type StartupGlobals = {
  window?: {
    addEventListener(type: string, handler: () => void): void;
    removeEventListener(type: string, handler: () => void): void;
  };
  isTauri?: true;
};

// Returns the suite-owned global slots cast to a shape this suite may install and clear.
function startupGlobals(): StartupGlobals {
  return globalThis as unknown as StartupGlobals;
}

// Installs a recording `window` and sets or omits the Tauri host marker, returning the listener log.
function installFakeWindow(onDesktopHost: boolean): RegisteredListener[] {
  const listeners: RegisteredListener[] = [];
  const globals = startupGlobals();
  globals.window = {
    addEventListener(type, handler) {
      listeners.push({ type, handler });
    },
    removeEventListener(type, handler) {
      const index = listeners.findIndex(
        (entry) => entry.type === type && entry.handler === handler,
      );
      if (index !== -1) {
        listeners.splice(index, 1);
      }
    },
  };
  if (onDesktopHost) {
    globals.isTauri = true;
  }
  return listeners;
}

// Lets the fire-and-forget promise chains of startup reports run before the next assertion.
async function settleReports(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

// Captures the host identifier log so assertions can target it without polluting test output.
let errorLog: ReturnType<typeof spyOn<typeof console, "error">>;

beforeEach(() => {
  errorLog = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errorLog.mockRestore();
  resetTestTransports();
  const globals = startupGlobals();
  delete globals.window;
  delete globals.isTauri;
});

describe("startup lifecycle host gate", () => {
  test("registers no failure listener and sends no startup command outside the desktop host", async () => {
    const listeners = installFakeWindow(false);
    const commands: string[] = [];
    installTestTransports({
      shell: {
        reportUiFailure: async (kind) => {
          commands.push(`report_ui_failure:${kind}`);
          return "PAMU-OFF-HOST";
        },
        notifyMainWindowReady: async () => {
          commands.push("main_window_ready");
        },
      },
    });

    watchUiFailures();
    reportUiFailure("render");
    notifyMainWindowReady();
    await settleReports();

    expect(listeners).toEqual([]);
    expect(commands).toEqual([]);

    // An off-host call is not counted as a report, so the category still reaches the host once later.
    startupGlobals().isTauri = true;
    reportUiFailure("render");
    reportUiFailure("render");
    await settleReports();
    expect(commands).toEqual(["report_ui_failure:render"]);
  });

  test("wires failure listeners and reports each failure category once per document on the desktop host", async () => {
    const listeners = installFakeWindow(true);
    const reports: UiFailure[] = [];
    const readyCalls: string[] = [];
    let acceptReady = true;
    const fake = installFakeTauriBridge({
      isTauri: true,
      handlers: {
        shell_report_ui_failure: (args) => {
          const kind = args?.kind as UiFailure;
          reports.push(kind);
          return `PAMU-${kind}`;
        },
        shell_main_window_ready: () => {
          readyCalls.push("shell_main_window_ready");
          if (!acceptReady) {
            throw new Error("rejected by the stub");
          }
          return null;
        },
      },
    });
    try {
      const disposeFirst = watchUiFailures();
      const disposeSecond = watchUiFailures();
      expect(disposeSecond).toBe(disposeFirst);
      expect(listeners.map((entry) => entry.type)).toEqual([
        "error",
        "unhandledrejection",
      ]);

      notifyMainWindowReady();
      await settleReports();
      expect(readyCalls).toEqual(["shell_main_window_ready"]);

      // A rejected ready notification is reported as a script failure carrying the host identifier.
      acceptReady = false;
      notifyMainWindowReady();
      await settleReports();
      expect(reports).toEqual(["script"]);
      expect(errorLog).toHaveBeenCalledWith("Pamu UI error ID: PAMU-script");

      // Repeated window failures, direct reports, and the rejected notification share one allowance per category.
      for (const entry of listeners) {
        entry.handler();
      }
      for (const entry of listeners) {
        entry.handler();
      }
      reportUiFailure("recoverable");
      reportUiFailure("recoverable");
      await settleReports();
      expect(reports).toEqual(["script", "unhandled_rejection", "recoverable"]);
      expect(readyCalls).toEqual([
        "shell_main_window_ready",
        "shell_main_window_ready",
      ]);

      // Disposing unregisters both global listeners and allows clean re-registration.
      disposeFirst();
      expect(listeners).toEqual([]);
      const disposeRebound = watchUiFailures();
      expect(listeners.map((entry) => entry.type)).toEqual([
        "error",
        "unhandledrejection",
      ]);
      disposeRebound();
      expect(listeners).toEqual([]);
    } finally {
      resetUiFailureReporting();
      fake.restore();
    }
  });
});
