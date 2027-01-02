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
  measureSetupTerminalDimensions,
  SetupTerminalModal,
  SetupTerminalModalPanel,
  shouldAllowSetupTerminalDialogClose,
} from "@/features/terminal/SetupTerminalModal";
import {
  createSetupTerminalSessionDriver,
  type SetupTerminalSessionSnapshot,
} from "@/features/terminal/useSetupTerminalSession";
import i18n from "@/i18n";
import type { SetupTerminalRequest } from "@/state";

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

const SAMPLE_REQUEST: SetupTerminalRequest = {
  provider: "claude",
  action: "install",
  providerName: "Claude Code",
  command: "curl -fsSL https://claude.ai/install.sh | bash",
  label: "Claude Code (install)",
};

function makeSnapshot(
  overrides: Partial<SetupTerminalSessionSnapshot> = {},
): SetupTerminalSessionSnapshot {
  return {
    session: null,
    spawning: false,
    spawnError: null,
    actionError: null,
    stopping: false,
    connectionState: "connected",
    rechecking: false,
    ...overrides,
  };
}

function renderPanel(snapshot: SetupTerminalSessionSnapshot): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <Dialog open>
        <SetupTerminalModalPanel
          request={SAMPLE_REQUEST}
          platform="linux"
          snapshot={snapshot}
          onSessionChange={() => {}}
          onConnectionStateChange={() => {}}
          onClosed={() => {}}
          onStop={() => {}}
          onRetry={() => {}}
          onClose={() => {}}
        />
      </Dialog>
    </I18nextProvider>,
  );
}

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

  test("awaits async onExitRecheck completion and clears rechecking when it resolves", async () => {
    let resolveRecheck!: () => void;
    let recheckCalls = 0;

    installTestTransports({
      agent: {
        createSetupTerminal: async () =>
          makeSession("setup-async-1", "running"),
        closeTerminal: async () => {},
      },
    });

    const driver = createSetupTerminalSessionDriver(
      {
        ...SAMPLE_REQUEST,
        onExitRecheck: () => {
          recheckCalls += 1;
          return new Promise<void>((resolve) => {
            resolveRecheck = resolve;
          });
        },
      },
      () => {},
    );

    await driver.start();
    driver.handleSessionChange(makeSession("setup-async-1", "exited", 0));
    driver.handleSessionChange(makeSession("setup-async-1", "exited", 0));

    expect(recheckCalls).toBe(1);
    expect(driver.getSnapshot().rechecking).toBe(true);
    expect(driver.getSnapshot().actionError).toBeNull();

    resolveRecheck();
    await flushMicrotasks();

    expect(driver.getSnapshot().rechecking).toBe(false);
    expect(driver.getSnapshot().actionError).toBeNull();
    expect(driver.getSnapshot().spawnError).toBeNull();
    driver.dispose();
  });

  test("clears rechecking and records actionError when onExitRecheck rejects", async () => {
    let rejectRecheck!: (error: Error) => void;

    installTestTransports({
      agent: {
        createSetupTerminal: async () =>
          makeSession("setup-reject-1", "running"),
        closeTerminal: async () => {},
      },
    });

    const driver = createSetupTerminalSessionDriver(
      {
        ...SAMPLE_REQUEST,
        onExitRecheck: () =>
          new Promise<void>((_resolve, reject) => {
            rejectRecheck = reject;
          }),
      },
      () => {},
    );

    await driver.start();
    driver.handleSessionChange(makeSession("setup-reject-1", "exited", 0));
    expect(driver.getSnapshot().rechecking).toBe(true);

    rejectRecheck(new Error("probe IPC timed out"));
    await flushMicrotasks();

    expect(driver.getSnapshot().rechecking).toBe(false);
    expect(driver.getSnapshot().actionError).toBe("probe IPC timed out");
    expect(driver.getSnapshot().spawnError).toBeNull();
    expect(driver.getSnapshot().session?.terminalId).toBe("setup-reject-1");
    driver.dispose();
  });

  test("ignores stale onExitRecheck settlement after retry or dispose", async () => {
    let nextId = 1;
    let rejectFirstRecheck!: (error: Error) => void;
    let resolveSecondRecheck!: () => void;
    let recheckAttempt = 0;

    installTestTransports({
      agent: {
        createSetupTerminal: async () =>
          makeSession(`setup-stale-${nextId++}`, "running"),
        closeTerminal: async () => {},
      },
    });

    const snapshots: SetupTerminalSessionSnapshot[] = [];
    const driver = createSetupTerminalSessionDriver(
      {
        ...SAMPLE_REQUEST,
        onExitRecheck: () => {
          recheckAttempt += 1;
          if (recheckAttempt === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectFirstRecheck = reject;
            });
          }
          return new Promise<void>((resolve) => {
            resolveSecondRecheck = resolve;
          });
        },
      },
      (snap) => snapshots.push(snap),
    );

    await driver.start();
    driver.handleSessionChange(makeSession("setup-stale-1", "exited", 0));
    expect(driver.getSnapshot().rechecking).toBe(true);

    // Retry while the first recheck is still in flight.
    await driver.retry();
    expect(driver.getSnapshot().session?.terminalId).toBe("setup-stale-2");
    expect(driver.getSnapshot().rechecking).toBe(false);
    expect(driver.getSnapshot().actionError).toBeNull();

    // Rejecting the stale first recheck must not mutate the new session.
    rejectFirstRecheck(new Error("stale recheck error"));
    await flushMicrotasks();
    expect(driver.getSnapshot().rechecking).toBe(false);
    expect(driver.getSnapshot().actionError).toBeNull();

    // Start a second recheck and dispose before it resolves.
    driver.handleSessionChange(makeSession("setup-stale-2", "exited", 0));
    expect(driver.getSnapshot().rechecking).toBe(true);
    const snapshotCountBeforeDispose = snapshots.length;
    driver.dispose();

    resolveSecondRecheck();
    await flushMicrotasks();
    expect(snapshots.length).toBe(snapshotCountBeforeDispose);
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
    await flushMicrotasks();
    expect(driver.getSnapshot().rechecking).toBe(false);

    // Start in-flight stop on setup-term-1, retry into setup-term-2, then fail old stop.
    const stopPromise = driver.stop();
    await driver.retry();
    expect(driver.getSnapshot().session?.terminalId).toBe("setup-term-2");
    rejectStop(new Error("stale stop failure"));
    await stopPromise;
    expect(driver.getSnapshot().session?.terminalId).toBe("setup-term-2");
    expect(driver.getSnapshot().spawnError).toBeNull();
    expect(driver.getSnapshot().actionError).toBeNull();
    expect(driver.getSnapshot().stopping).toBe(false);
    driver.dispose();
  });

  test("records stopTerminal rejection in actionError without clearing mounted session or spawnError", async () => {
    let failStop = true;

    installTestTransports({
      agent: {
        createSetupTerminal: async () => makeSession("setup-stop-1", "running"),
        stopTerminal: async (terminalId) => {
          if (failStop) {
            throw new Error("permission denied stopping PTY");
          }
          return makeSession(terminalId, "exited", 130);
        },
        closeTerminal: async () => {},
      },
    });

    const driver = createSetupTerminalSessionDriver(SAMPLE_REQUEST, () => {});
    await driver.start();

    await driver.stop();
    expect(driver.getSnapshot().stopping).toBe(false);
    expect(driver.getSnapshot().session?.terminalId).toBe("setup-stop-1");
    expect(driver.getSnapshot().session?.status).toBe("running");
    expect(driver.getSnapshot().spawnError).toBeNull();
    expect(driver.getSnapshot().actionError).toBe(
      "permission denied stopping PTY",
    );

    // A subsequent stop attempt clears the prior actionError before calling stopTerminal.
    failStop = false;
    await driver.stop();
    expect(driver.getSnapshot().stopping).toBe(false);
    expect(driver.getSnapshot().actionError).toBeNull();
    expect(driver.getSnapshot().session?.status).toBe("exited");
    driver.dispose();
  });

  test("clears stale actionError when live session exits naturally", async () => {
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
    expect(driver.getSnapshot().actionError).toContain("PTY stop denied");
    expect(driver.getSnapshot().session?.status).toBe("running");

    // Exiting clears the stale actionError cleanly.
    driver.handleSessionChange(makeSession("setup-term-stop", "exited", 0));
    expect(driver.getSnapshot().actionError).toBeNull();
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
    expect(driver.getSnapshot().actionError).toBeNull();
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

  test("SetupTerminalModalPanel renders AppSpinner for loading and stopping states", () => {
    const loadingMarkup = renderPanel(makeSnapshot({ spawning: true }));
    expect(loadingMarkup).toContain('data-testid="setup-terminal-loading"');
    expect(loadingMarkup).toContain('data-slot="spinner"');

    const stoppingMarkup = renderPanel(
      makeSnapshot({
        session: makeSession("setup-ui-1", "running"),
        stopping: true,
      }),
    );
    expect(stoppingMarkup).toContain('data-testid="setup-terminal-stop"');
    expect(stoppingMarkup).toContain("disabled");
    expect(stoppingMarkup).toContain('data-slot="spinner"');
    expect(stoppingMarkup).toContain(i18n.t("terminal.setupModalStopping"));
  });

  test("SetupTerminalModalPanel renders inline alert for stop and recheck errors while keeping TerminalViewport mounted", () => {
    const stopErrorMarkup = renderPanel(
      makeSnapshot({
        session: makeSession("setup-ui-2", "running"),
        actionError: "stop PTY failed",
      }),
    );
    expect(stopErrorMarkup).toContain('data-testid="terminal-xterm-host"');
    expect(stopErrorMarkup).toContain(
      'data-testid="setup-terminal-action-error"',
    );
    expect(stopErrorMarkup).toContain('role="alert"');
    expect(stopErrorMarkup).toContain("stop PTY failed");
    expect(stopErrorMarkup).toContain('data-testid="setup-terminal-status"');
    expect(stopErrorMarkup).toContain(`>${i18n.t("terminal.statusRunning")}<`);

    const recheckingMarkup = renderPanel(
      makeSnapshot({
        session: makeSession("setup-ui-3", "exited", 0),
        rechecking: true,
      }),
    );
    expect(recheckingMarkup).toContain(
      'data-testid="setup-terminal-rechecking"',
    );

    const recheckErrorMarkup = renderPanel(
      makeSnapshot({
        session: makeSession("setup-ui-3", "exited", 0),
        rechecking: false,
        actionError: "readiness probe failed",
      }),
    );
    expect(recheckErrorMarkup).not.toContain(
      'data-testid="setup-terminal-rechecking"',
    );
    expect(recheckErrorMarkup).toContain('data-testid="terminal-xterm-host"');
    expect(recheckErrorMarkup).toContain(
      'data-testid="setup-terminal-action-error"',
    );
    expect(recheckErrorMarkup).toContain('role="alert"');
    expect(recheckErrorMarkup).toContain("readiness probe failed");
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
    const markup = renderPanel(makeSnapshot({ spawnError: "spawn failed" }));
    expect(markup).toContain(
      'data-testid="setup-terminal-status" role="status" aria-live="polite" aria-atomic="true"',
    );
    expect(markup).toContain('data-testid="setup-terminal-error" role="alert"');
  });

  test("blocks backdrop and Escape dismissal while setup PTY is running, while allowing explicit close and post-exit dismissal", () => {
    expect(shouldAllowSetupTerminalDialogClose(true, "outside-press")).toBe(
      false,
    );
    expect(shouldAllowSetupTerminalDialogClose(true, "escape-key")).toBe(false);
    expect(shouldAllowSetupTerminalDialogClose(true, "close-watcher")).toBe(
      false,
    );
    expect(shouldAllowSetupTerminalDialogClose(true, "close-press")).toBe(true);
    expect(shouldAllowSetupTerminalDialogClose(true, undefined)).toBe(true);

    // Once exited or failed, backdrop and Escape dismiss normally.
    expect(shouldAllowSetupTerminalDialogClose(false, "outside-press")).toBe(
      true,
    );
    expect(shouldAllowSetupTerminalDialogClose(false, "escape-key")).toBe(true);
  });

  test("measures valid cols and rows from viewport container before spawning setup PTY and forwards them on start and retry", async () => {
    expect(measureSetupTerminalDimensions(null)).toBeNull();
    expect(
      measureSetupTerminalDimensions({ clientWidth: 0, clientHeight: 300 }),
    ).toBeNull();
    expect(
      measureSetupTerminalDimensions({ clientWidth: 720, clientHeight: 0 }),
    ).toBeNull();

    const measured = measureSetupTerminalDimensions(
      { clientWidth: 740, clientHeight: 352 },
      { fontFamily: "monospace", fontSize: 13, lineHeight: 1.538 },
    );
    expect(measured).not.toBeNull();
    expect(measured?.cols).toBeGreaterThanOrEqual(80);
    expect(measured?.rows).toBeGreaterThanOrEqual(15);

    const createdInputs: CreateSetupTerminalInput[] = [];
    let nextId = 1;
    installTestTransports({
      agent: {
        createSetupTerminal: async (input) => {
          createdInputs.push(input);
          return makeSession(`setup-sized-${nextId++}`, "running");
        },
        closeTerminal: async () => {},
      },
    });

    const driver = createSetupTerminalSessionDriver(SAMPLE_REQUEST, () => {});
    await driver.start(measured ?? undefined);
    await driver.retry({ cols: 112, rows: 28 });

    expect(createdInputs).toEqual([
      {
        provider: "claude",
        action: "install",
        label: "Claude Code (install)",
        cols: measured?.cols,
        rows: measured?.rows,
      },
      {
        provider: "claude",
        action: "install",
        label: "Claude Code (install)",
        cols: 112,
        rows: 28,
      },
    ]);
    driver.dispose();
  });
});
