/**
 * Unit and SSR tests for `SetupTerminalModal` and `createSetupTerminalSessionDriver`:
 * verifies workspace-free setup PTY creation, `TerminalStatus::Exited` triggering automatic
 * readiness recheck once per session, Stop/Retry/Close cleanup, and in-flight spawn cancellation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import "@/i18n";
import type {
  CreateSetupTerminalInput,
  TerminalSessionInfo,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import { Dialog } from "@/components/ui/dialog";
import {
  focusSetupTerminalControl,
  SetupTerminalModal,
  SetupTerminalModalContent,
} from "@/features/terminal/SetupTerminalModal";
import {
  createSetupTerminalSessionDriver,
  type SetupTerminalSessionSnapshot,
} from "@/features/terminal/useSetupTerminalSession";
import i18n from "@/i18n";

function makeSession(
  terminalId: string,
  status: TerminalSessionInfo["status"] = "running",
  exitCode: number | null = null,
): TerminalSessionInfo {
  return {
    terminalId,
    workspaceId: "00000000-0000-0000-0000-000000000000",
    worktreePath: null,
    executionRootKey: "__pamu_setup__",
    cwd: "/home/tester",
    shell: "/bin/sh",
    label: "Claude Code (install)",
    status,
    pid: status === "running" ? 4321 : null,
    exitCode,
    exitSignal: null,
    cols: 80,
    rows: 24,
    error: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

afterEach(() => {
  resetAppStateForTests();
});

describe("SetupTerminalModal and setup session driver", () => {
  test("spawns workspace-free setup PTY, stops cleanly, triggers onExitRecheck once on exit, and supports Retry", async () => {
    const createdInputs: CreateSetupTerminalInput[] = [];
    const stoppedIds: string[] = [];
    const closedIds: string[] = [];
    let nextId = 1;

    installTestTransports({
      agent: {
        createSetupTerminal: async (input) => {
          createdInputs.push(input);
          return makeSession(`setup-term-${nextId++}`, "running");
        },
        stopTerminal: async (terminalId) => {
          stoppedIds.push(terminalId);
          return makeSession(terminalId, "exited", 130);
        },
        closeTerminal: async (terminalId) => {
          closedIds.push(terminalId);
        },
      },
    });

    let recheckCount = 0;
    const snapshots: SetupTerminalSessionSnapshot[] = [];
    const driver = createSetupTerminalSessionDriver(
      {
        provider: "claude",
        action: "install",
        providerName: "Claude Code",
        command: "curl -fsSL https://claude.ai/install.sh | bash",
        label: "Claude Code (install)",
        onExitRecheck: () => {
          recheckCount += 1;
        },
      },
      (snap) => snapshots.push(snap),
    );

    await driver.start();
    expect(createdInputs).toEqual([
      {
        provider: "claude",
        action: "install",
        label: "Claude Code (install)",
      },
    ]);
    expect(driver.getSnapshot().session?.terminalId).toBe("setup-term-1");
    expect(driver.getSnapshot().spawning).toBe(false);
    expect(recheckCount).toBe(0);

    // Stopping sends stopTerminal.
    await driver.stop();
    expect(stoppedIds).toEqual(["setup-term-1"]);

    // Exited status fires onExitRecheck exactly once for setup-term-1 even if delivered twice.
    driver.handleSessionChange(makeSession("setup-term-1", "exited", 0));
    driver.handleSessionChange(makeSession("setup-term-1", "exited", 0));
    expect(recheckCount).toBe(1);
    expect(driver.getSnapshot().rechecking).toBe(true);

    // Retrying closes setup-term-1, spawns setup-term-2, and re-enables exit recheck for setup-term-2.
    await driver.retry();
    expect(closedIds).toEqual(["setup-term-1"]);
    expect(driver.getSnapshot().session?.terminalId).toBe("setup-term-2");
    expect(driver.getSnapshot().rechecking).toBe(false);

    driver.handleSessionChange(makeSession("setup-term-2", "exited", 0));
    expect(recheckCount).toBe(2);

    // Disposing reclaims setup-term-2.
    driver.dispose();
    expect(closedIds).toEqual(["setup-term-1", "setup-term-2"]);
    expect(snapshots.length).toBeGreaterThan(0);
  });

  test("closes late-resolving setup PTY if disposed while spawn is still in flight", async () => {
    const closedIds: string[] = [];
    let resolveSpawn!: (session: TerminalSessionInfo) => void;

    installTestTransports({
      agent: {
        createSetupTerminal: () =>
          new Promise<TerminalSessionInfo>((resolve) => {
            resolveSpawn = resolve;
          }),
        closeTerminal: async (terminalId) => {
          closedIds.push(terminalId);
        },
      },
    });

    const driver = createSetupTerminalSessionDriver(
      {
        provider: "codex",
        action: "login",
        providerName: "Codex",
        command: "codex login",
      },
      () => {},
    );

    const startPromise = driver.start();
    driver.dispose();
    resolveSpawn(makeSession("late-setup-term", "running"));
    await startPromise;

    expect(closedIds).toEqual(["late-setup-term"]);
  });

  test("resets rechecking on async settlement and ignores stale session or stop events after retry", async () => {
    let nextId = 1;
    let resolveRecheck!: () => void;
    let rejectStop!: (error: Error) => void;

    installTestTransports({
      agent: {
        createSetupTerminal: async () =>
          makeSession(`setup-term-${nextId++}`, "running"),
        stopTerminal: () =>
          new Promise<TerminalSessionInfo>((_resolve, reject) => {
            rejectStop = reject;
          }),
        closeTerminal: async () => {},
      },
    });

    const driver = createSetupTerminalSessionDriver(
      {
        provider: "claude",
        action: "install",
        providerName: "Claude Code",
        command: "install",
        onExitRecheck: () =>
          new Promise<void>((resolve) => {
            resolveRecheck = resolve;
          }),
      },
      () => {},
    );

    await driver.start();
    // Stale event from unrelated terminal is ignored.
    driver.handleSessionChange(makeSession("other-term", "exited", 1));
    expect(driver.getSnapshot().session?.terminalId).toBe("setup-term-1");
    expect(driver.getSnapshot().rechecking).toBe(false);

    // Exited active session turns rechecking on, then off when promise settles.
    driver.handleSessionChange(makeSession("setup-term-1", "exited", 0));
    expect(driver.getSnapshot().rechecking).toBe(true);
    resolveRecheck();
    await Promise.resolve();
    await Promise.resolve();
    expect(driver.getSnapshot().rechecking).toBe(false);

    // Start in-flight stop on setup-term-1, retry into setup-term-2, then fail old stop.
    const stopPromise = driver.stop();
    await driver.retry();
    expect(driver.getSnapshot().session?.terminalId).toBe("setup-term-2");
    rejectStop(new Error("stale stop failure"));
    await stopPromise;
    expect(driver.getSnapshot().session?.terminalId).toBe("setup-term-2");
    expect(driver.getSnapshot().spawnError).toBeNull();
    expect(driver.getSnapshot().stopping).toBe(false);
    driver.dispose();
  });

  test("records stopError separately from spawnError without marking live session failed", async () => {
    installTestTransports({
      agent: {
        createSetupTerminal: async () =>
          makeSession("setup-term-stop", "running"),
        stopTerminal: async () => {
          throw new Error("PTY stop denied");
        },
        closeTerminal: async () => {},
      },
    });

    const driver = createSetupTerminalSessionDriver(
      {
        provider: "claude",
        action: "install",
        providerName: "Claude Code",
        command: "install",
      },
      () => {},
    );
    await driver.start();
    await driver.stop();
    expect(driver.getSnapshot().spawnError).toBeNull();
    expect(driver.getSnapshot().stopError).toContain("PTY stop denied");
    expect(driver.getSnapshot().session?.status).toBe("running");

    // Exiting clears the stale stopError cleanly.
    driver.handleSessionChange(makeSession("setup-term-stop", "exited", 0));
    expect(driver.getSnapshot().stopError).toBeNull();
    driver.dispose();
  });

  test("ignores late stop rejection after active session already exited naturally", async () => {
    let rejectStop!: (error: Error) => void;
    installTestTransports({
      agent: {
        createSetupTerminal: async () =>
          makeSession("setup-term-natural-exit", "running"),
        stopTerminal: () =>
          new Promise<TerminalSessionInfo>((_resolve, reject) => {
            rejectStop = reject;
          }),
        closeTerminal: async () => {},
      },
    });

    const driver = createSetupTerminalSessionDriver(
      {
        provider: "claude",
        action: "install",
        providerName: "Claude Code",
        command: "install",
      },
      () => {},
    );
    await driver.start();
    const stopPromise = driver.stop();
    driver.handleSessionChange(
      makeSession("setup-term-natural-exit", "exited", 0),
    );
    rejectStop(new Error("already exited"));
    await stopPromise;
    expect(driver.getSnapshot().stopError).toBeNull();
    driver.dispose();
  });

  test("transitions active session to exited and triggers recheck when handleClosed fires before stop settles", async () => {
    let resolveStop!: (session: TerminalSessionInfo) => void;
    let recheckCount = 0;
    installTestTransports({
      agent: {
        createSetupTerminal: async () =>
          makeSession("setup-term-close-race", "running"),
        stopTerminal: () =>
          new Promise<TerminalSessionInfo>((resolve) => {
            resolveStop = resolve;
          }),
        closeTerminal: async () => {},
      },
    });

    const driver = createSetupTerminalSessionDriver(
      {
        provider: "claude",
        action: "install",
        providerName: "Claude Code",
        command: "install",
        onExitRecheck: () => {
          recheckCount += 1;
        },
      },
      () => {},
    );
    await driver.start();
    const stopPromise = driver.stop();
    expect(driver.getSnapshot().stopping).toBe(true);

    driver.handleClosed("setup-term-close-race");
    expect(driver.getSnapshot().stopping).toBe(false);
    expect(driver.getSnapshot().session?.status).toBe("exited");
    expect(recheckCount).toBe(1);

    // Late stop completion must not revert the exited session or leave stopping stuck.
    resolveStop(makeSession("setup-term-close-race", "running"));
    await stopPromise;
    expect(driver.getSnapshot().stopping).toBe(false);
    expect(driver.getSnapshot().session?.status).toBe("exited");
    driver.dispose();
  });

  test("round7: late stop completion after sessionChange(exited) does not overwrite exited session", async () => {
    let resolveStop!: (session: TerminalSessionInfo) => void;
    installTestTransports({
      agent: {
        createSetupTerminal: async () =>
          makeSession("setup-term-exit-race", "running"),
        stopTerminal: () =>
          new Promise<TerminalSessionInfo>((resolve) => {
            resolveStop = resolve;
          }),
        closeTerminal: async () => {},
      },
    });
    const driver = createSetupTerminalSessionDriver(
      {
        provider: "claude",
        action: "install",
        providerName: "Claude Code",
        command: "install",
        onExitRecheck: () => {},
      },
      () => {},
    );
    await driver.start();
    const stopPromise = driver.stop();
    driver.handleSessionChange(
      makeSession("setup-term-exit-race", "exited", 42),
    );
    expect(driver.getSnapshot().session?.status).toBe("exited");
    expect(driver.getSnapshot().session?.exitCode).toBe(42);

    resolveStop(makeSession("setup-term-exit-race", "running", null));
    await stopPromise;
    expect(driver.getSnapshot().session?.status).toBe("exited");
    expect(driver.getSnapshot().session?.exitCode).toBe(42);
    expect(driver.getSnapshot().stopping).toBe(false);
    driver.dispose();
  });

  test("round8: stop() returning status exited triggers onExitRecheck once", async () => {
    let recheckCount = 0;
    installTestTransports({
      agent: {
        createSetupTerminal: async () =>
          makeSession("setup-term-stop-exited", "running"),
        stopTerminal: async () =>
          makeSession("setup-term-stop-exited", "exited", 0),
        closeTerminal: async () => {},
      },
    });
    const driver = createSetupTerminalSessionDriver(
      {
        provider: "claude",
        action: "install",
        providerName: "Claude Code",
        command: "install",
        onExitRecheck: () => {
          recheckCount += 1;
        },
      },
      () => {},
    );
    await driver.start();
    await driver.stop();
    expect(driver.getSnapshot().session?.status).toBe("exited");
    expect(recheckCount).toBe(1);
    driver.handleClosed("setup-term-stop-exited");
    expect(recheckCount).toBe(1);
    driver.dispose();
  });

  test("SetupTerminalModal renders empty when closed", () => {
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SetupTerminalModal
          request={null}
          platform="linux"
          onClose={() => {}}
        />
      </I18nextProvider>,
    );
    expect(markup).toBe("");
  });

  test("focusSetupTerminalControl focuses the first enabled control in Stop -> Retry -> Close -> dialog-close order", () => {
    expect(focusSetupTerminalControl(null)).toBe(false);

    const makeDialogEl = (availableSelectors: string[]) => {
      const focused: string[] = [];
      const el = {
        querySelector(selector: string) {
          if (!availableSelectors.includes(selector)) return null;
          return {
            focus() {
              focused.push(selector);
            },
          };
        },
      } as unknown as HTMLElement;
      return { el, focused };
    };

    // Running state: enabled Stop button takes priority over Close and dialog-close.
    const running = makeDialogEl([
      '[data-testid="setup-terminal-stop"]:not(:disabled)',
      '[data-testid="setup-terminal-close"]:not(:disabled)',
      '[data-slot="dialog-close"]:not(:disabled)',
    ]);
    expect(focusSetupTerminalControl(running.el)).toBe(true);
    expect(running.focused).toEqual([
      '[data-testid="setup-terminal-stop"]:not(:disabled)',
    ]);

    // Stopping state: Stop is disabled (not matched by :not(:disabled)) and Retry is absent, so Close is focused.
    const stopping = makeDialogEl([
      '[data-testid="setup-terminal-close"]:not(:disabled)',
      '[data-slot="dialog-close"]:not(:disabled)',
    ]);
    expect(focusSetupTerminalControl(stopping.el)).toBe(true);
    expect(stopping.focused).toEqual([
      '[data-testid="setup-terminal-close"]:not(:disabled)',
    ]);

    // Exited or error state: Stop is absent, Retry is enabled and focused before Close.
    const exitedOrError = makeDialogEl([
      '[data-testid="setup-terminal-retry"]:not(:disabled)',
      '[data-testid="setup-terminal-close"]:not(:disabled)',
      '[data-slot="dialog-close"]:not(:disabled)',
    ]);
    expect(focusSetupTerminalControl(exitedOrError.el)).toBe(true);
    expect(exitedOrError.focused).toEqual([
      '[data-testid="setup-terminal-retry"]:not(:disabled)',
    ]);

    // Fallback to top-right dialog-close when footer buttons are unavailable.
    const dialogCloseOnly = makeDialogEl([
      '[data-slot="dialog-close"]:not(:disabled)',
    ]);
    expect(focusSetupTerminalControl(dialogCloseOnly.el)).toBe(true);
    expect(dialogCloseOnly.focused).toEqual([
      '[data-slot="dialog-close"]:not(:disabled)',
    ]);

    // Empty dialog without focusable controls returns false.
    const empty = makeDialogEl([]);
    expect(focusSetupTerminalControl(empty.el)).toBe(false);
    expect(empty.focused).toEqual([]);
  });

  test("SetupTerminalModal exposes ARIA live region roles on status and error banners", () => {
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <Dialog open>
          <SetupTerminalModalContent
            request={{
              provider: "claude",
              action: "install",
              providerName: "Claude Code",
              command: "curl -fsSL https://claude.ai/install.sh | bash",
            }}
            platform="linux"
            session={null}
            spawning={false}
            spawnError="spawn failed"
            stopError={null}
            stopping={false}
            rechecking={false}
            onSessionChange={() => {}}
            onConnectionStateChange={() => {}}
            onClosed={() => {}}
            onStop={() => {}}
            onRetry={() => {}}
            onClose={() => {}}
            onEscapeFocus={() => {}}
          />
        </Dialog>
      </I18nextProvider>,
    );
    expect(markup).toContain(
      'data-testid="setup-terminal-status" role="status" aria-live="polite" aria-atomic="true"',
    );
    expect(markup).toContain('data-testid="setup-terminal-error" role="alert"');
  });
});
