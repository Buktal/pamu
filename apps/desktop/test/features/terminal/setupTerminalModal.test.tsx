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
  SetupTerminalModal,
  SetupTerminalModalPanel,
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
    expect(stopErrorMarkup).toContain(
      `data-testid="setup-terminal-status" class="shrink-0 rounded-full border border-border bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">${i18n.t("terminal.statusRunning")}</span>`,
    );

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
});
