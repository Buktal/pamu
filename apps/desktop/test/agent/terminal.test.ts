/**
 * Unit tests for the frontend terminal transport seam, bounds failure propagation,
 * and v4 `terminalShell` settings/shell-info precedence.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  MAX_ACTIVE_TERMINALS_GLOBAL,
  MAX_TERMINALS_PER_EXECUTION_ROOT,
  TERMINAL_MAX_WRITE_BYTES,
  type TerminalSessionInfo,
  type TerminalStreamEvent,
} from "@pamu/contracts";
import {
  createCommandFailure,
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  attachTerminal,
  clearTerminal,
  closeTerminal,
  createTerminal,
  listTerminals,
  registerWorkspace,
  resizeTerminal,
  restartTerminal,
  stopTerminal,
  writeTerminal,
} from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import {
  getDesktopSettings,
  getTerminalShellInfo,
  updateDesktopSettings,
} from "@/agent/shell";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

afterEach(() => {
  resetTestTransports();
});

describe("frontend terminal transport facade", () => {
  test("supports full lifecycle: create, attach snapshot+deltas, write, resize, stop, restart, clear, close", async () => {
    const now = 1_700_000_000_000;
    const sessionRef: { current: TerminalSessionInfo | null } = {
      current: null,
    };
    const streamChannel = createEventChannel<TerminalStreamEvent>();
    let detached = false;

    installTestTransports({
      agent: {
        registerWorkspace: async (path) => ({
          id: "ws-pamu",
          path,
          name: "pamu",
          available: true,
          isGitRepo: true,
          gitBranch: "main",
          lastOpenedAt: now,
          defaultInstanceId: null,
          defaultModelId: null,
          defaultPermissionMode: null,
        }),
        createTerminal: async (input) => {
          sessionRef.current = {
            terminalId: "term-1",
            workspaceId: input.workspaceId,
            worktreePath: input.worktreePath ?? null,
            executionRootKey: input.worktreePath ?? "",
            cwd: input.cwd ?? "/work/pamu",
            shell: input.shell ?? "/bin/zsh",
            label: input.label ?? "pamu",
            status: "running",
            pid: 4242,
            exitCode: null,
            exitSignal: null,
            cols: input.cols ?? 80,
            rows: input.rows ?? 24,
            error: null,
            createdAt: now,
            updatedAt: now,
          };
          return { ...sessionRef.current };
        },
        attachTerminal: async (terminalId, onEvent) => {
          if (
            !sessionRef.current ||
            sessionRef.current.terminalId !== terminalId
          ) {
            throw createCommandFailure("terminal_not_found", "Not found");
          }
          const unlisten = await streamChannel.subscribe(onEvent);
          const snapshot = {
            session: { ...sessionRef.current },
            scrollback: "",
            truncated: false,
            cols: sessionRef.current.cols,
            rows: sessionRef.current.rows,
            seq: 1,
          };
          onEvent({ type: "snapshot", snapshot });
          return {
            subscriptionId: "sub-1",
            snapshot,
            detach: async () => {
              detached = true;
              unlisten();
            },
          };
        },
        writeTerminal: async () => {},
        resizeTerminal: async ({ terminalId, cols, rows }) => {
          if (
            !sessionRef.current ||
            sessionRef.current.terminalId !== terminalId
          ) {
            throw createCommandFailure("terminal_not_found", "Not found");
          }
          sessionRef.current = { ...sessionRef.current, cols, rows };
          return { ...sessionRef.current };
        },
        listTerminals: async (workspaceId) => {
          if (!sessionRef.current) return [];
          if (workspaceId && sessionRef.current.workspaceId !== workspaceId) {
            return [];
          }
          return [{ ...sessionRef.current }];
        },
        restartTerminal: async () => {
          if (!sessionRef.current) {
            throw createCommandFailure("terminal_not_found", "Not found");
          }
          sessionRef.current = {
            ...sessionRef.current,
            status: "running",
            exitCode: null,
          };
          return { ...sessionRef.current };
        },
        clearTerminal: async (terminalId) => {
          streamChannel.emit({ type: "cleared", terminalId, seq: 5 });
        },
        stopTerminal: async () => {
          if (!sessionRef.current) {
            throw createCommandFailure("terminal_not_found", "Not found");
          }
          sessionRef.current = {
            ...sessionRef.current,
            status: "exited",
            pid: null,
          };
          return { ...sessionRef.current };
        },
        closeTerminal: async () => {
          sessionRef.current = null;
        },
      },
    });

    const ws = await registerWorkspace("/work/pamu");
    const created = await createTerminal({
      workspaceId: ws.id,
      cwd: null,
      shell: null,
      label: null,
      cols: 100,
      rows: 30,
    });
    expect(created.status).toBe("running");
    expect(created.label).toBe("pamu");
    expect(created.cols).toBe(100);
    expect(created.rows).toBe(30);

    const events: TerminalStreamEvent[] = [];
    const handle = await attachTerminal(created.terminalId, (event) => {
      events.push(event);
    });
    expect(events[0]?.type).toBe("snapshot");

    await writeTerminal({
      terminalId: created.terminalId,
      data: "echo 你好\n",
    });
    streamChannel.emit({
      type: "output",
      terminalId: created.terminalId,
      seq: 2,
      data: "你好\r\n",
    });
    expect(
      events.some((e) => e.type === "output" && e.data === "你好\r\n"),
    ).toBe(true);

    const resized = await resizeTerminal({
      terminalId: created.terminalId,
      cols: 120,
      rows: 40,
    });
    expect(resized.cols).toBe(120);
    expect(resized.rows).toBe(40);

    streamChannel.emit({
      type: "resyncRequired",
      terminalId: created.terminalId,
      seq: 3,
      droppedBytes: 300_000,
    });
    expect(events.some((e) => e.type === "resyncRequired")).toBe(true);

    if (sessionRef.current) {
      sessionRef.current = {
        ...sessionRef.current,
        status: "exited",
        pid: null,
        exitCode: 42,
      };
      streamChannel.emit({
        type: "stateChanged",
        seq: 4,
        session: { ...sessionRef.current },
      });
    }
    const listedAfterExit = await listTerminals(ws.id);
    expect(listedAfterExit[0]?.status).toBe("exited");
    expect(listedAfterExit[0]?.exitCode).toBe(42);

    const restarted = await restartTerminal(created.terminalId);
    expect(restarted.status).toBe("running");
    expect(restarted.exitCode).toBeNull();

    await clearTerminal(created.terminalId);
    expect(events.some((e) => e.type === "cleared")).toBe(true);

    const stopped = await stopTerminal(created.terminalId);
    expect(stopped.status).toBe("exited");

    await handle.detach();
    expect(detached).toBe(true);
    await closeTerminal(created.terminalId);
    expect(await listTerminals(ws.id)).toHaveLength(0);
  });

  test("propagates 4-per-workspace, 8-global-active, and 64 KiB write bound CommandFailure codes", async () => {
    const encoder = new TextEncoder();
    const sessions: TerminalSessionInfo[] = [];
    let seqId = 0;

    installTestTransports({
      agent: {
        registerWorkspace: async (path) => ({
          id: `ws-${path.split("/").pop()}`,
          path,
          name: path.split("/").pop() ?? "ws",
          available: true,
          isGitRepo: false,
          gitBranch: null,
          lastOpenedAt: 1_000,
          defaultInstanceId: null,
          defaultModelId: null,
          defaultPermissionMode: null,
        }),
        createTerminal: async (input) => {
          const wsCount = sessions.filter(
            (s) => s.workspaceId === input.workspaceId,
          ).length;
          if (wsCount >= MAX_TERMINALS_PER_EXECUTION_ROOT) {
            throw createCommandFailure(
              "terminal_execution_root_limit_reached",
              "Workspace terminal limit reached",
            );
          }
          if (sessions.length >= MAX_ACTIVE_TERMINALS_GLOBAL) {
            throw createCommandFailure(
              "terminal_global_limit_reached",
              "Global terminal limit reached",
            );
          }
          seqId += 1;
          const info: TerminalSessionInfo = {
            terminalId: `term-${seqId}`,
            workspaceId: input.workspaceId,
            worktreePath: input.worktreePath ?? null,
            executionRootKey: input.worktreePath ?? "",
            cwd: input.cwd ?? "/work",
            shell: "/bin/sh",
            label: input.label ?? `term-${seqId}`,
            status: "running",
            pid: 1000 + seqId,
            exitCode: null,
            exitSignal: null,
            cols: input.cols ?? 80,
            rows: input.rows ?? 24,
            error: null,
            createdAt: 1_000,
            updatedAt: 1_000,
          };
          sessions.push(info);
          return info;
        },
        listTerminals: async (workspaceId) =>
          workspaceId
            ? sessions.filter((s) => s.workspaceId === workspaceId)
            : [...sessions],
        writeTerminal: async ({ data }) => {
          if (encoder.encode(data).byteLength > TERMINAL_MAX_WRITE_BYTES) {
            throw createCommandFailure(
              "terminal_write_too_large",
              "Write exceeds 64 KiB limit",
            );
          }
        },
      },
    });

    const ws1 = await registerWorkspace("/work/one");
    const ws2 = await registerWorkspace("/work/two");
    const ws3 = await registerWorkspace("/work/three");

    for (let i = 0; i < MAX_TERMINALS_PER_EXECUTION_ROOT; i += 1) {
      await createTerminal({
        workspaceId: ws1.id,
        cwd: null,
        shell: null,
        label: null,
        cols: null,
        rows: null,
      });
    }
    let wsLimitErr: unknown;
    try {
      await createTerminal({
        workspaceId: ws1.id,
        cwd: null,
        shell: null,
        label: null,
        cols: null,
        rows: null,
      });
    } catch (error) {
      wsLimitErr = error;
    }
    expect(
      hasCommandFailureCode(
        wsLimitErr,
        "terminal_execution_root_limit_reached",
      ),
    ).toBe(true);

    for (let i = 0; i < MAX_TERMINALS_PER_EXECUTION_ROOT; i += 1) {
      await createTerminal({
        workspaceId: ws2.id,
        cwd: null,
        shell: null,
        label: null,
        cols: null,
        rows: null,
      });
    }
    expect(await listTerminals()).toHaveLength(MAX_ACTIVE_TERMINALS_GLOBAL);
    let globalLimitErr: unknown;
    try {
      await createTerminal({
        workspaceId: ws3.id,
        cwd: null,
        shell: null,
        label: null,
        cols: null,
        rows: null,
      });
    } catch (error) {
      globalLimitErr = error;
    }
    expect(
      hasCommandFailureCode(globalLimitErr, "terminal_global_limit_reached"),
    ).toBe(true);

    const first = (await listTerminals(ws1.id))[0];
    if (!first) {
      throw new Error("expected first terminal in workspace 1");
    }
    let writeLimitErr: unknown;
    try {
      await writeTerminal({
        terminalId: first.terminalId,
        data: "a".repeat(TERMINAL_MAX_WRITE_BYTES + 1),
      });
    } catch (error) {
      writeLimitErr = error;
    }
    expect(
      hasCommandFailureCode(writeLimitErr, "terminal_write_too_large"),
    ).toBe(true);
  });

  test("persists terminalShell setting and reflects env override > settings > auto-detect precedence", async () => {
    let settings = DEFAULT_DESKTOP_SETTINGS;
    let envOverride: string | null = null;
    const autoDetectedShell = "/bin/zsh";

    installTestTransports({
      shell: {
        getDesktopSettings: async () => settings,
        updateDesktopSettings: async (patch) => {
          settings = applySettingsPatch(settings, patch);
          return settings;
        },
        getTerminalShellInfo: async () => {
          if (envOverride) {
            return {
              effectiveShell: envOverride,
              source: "envOverride",
              envOverride,
              configuredShell: settings.terminalShell,
              autoDetectedShell,
            };
          }
          if (settings.terminalShell) {
            return {
              effectiveShell: settings.terminalShell,
              source: "settings",
              envOverride: null,
              configuredShell: settings.terminalShell,
              autoDetectedShell,
            };
          }
          return {
            effectiveShell: autoDetectedShell,
            source: "autoDetected",
            envOverride: null,
            configuredShell: null,
            autoDetectedShell,
          };
        },
      },
    });

    expect((await getDesktopSettings()).terminalShell).toBeNull();
    expect((await getTerminalShellInfo()).source).toBe("autoDetected");
    expect((await getTerminalShellInfo()).effectiveShell).toBe("/bin/zsh");

    const updated = await updateDesktopSettings({
      terminalShell: '  "/usr/local/bin/bash"  ',
    });
    expect(updated.terminalShell).toBe("/usr/local/bin/bash");
    expect((await getTerminalShellInfo()).source).toBe("settings");
    expect((await getTerminalShellInfo()).effectiveShell).toBe(
      "/usr/local/bin/bash",
    );

    envOverride = "/opt/custom/fish";
    const envInfo = await getTerminalShellInfo();
    expect(envInfo.source).toBe("envOverride");
    expect(envInfo.effectiveShell).toBe("/opt/custom/fish");
    expect(envInfo.envOverride).toBe("/opt/custom/fish");

    const cleared = applySettingsPatch(updated, { terminalShell: null });
    expect(cleared.terminalShell).toBeNull();
    expect(DEFAULT_DESKTOP_SETTINGS.terminalShell).toBeNull();
  });
});
