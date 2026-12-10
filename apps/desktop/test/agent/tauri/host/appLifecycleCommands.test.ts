/**
 * Seam unit tests for the application lifecycle command shard `createAppLifecycleCommands(bridge)` of the desktop adapter.
 * Verifies exact IPC command names and payload shapes for startup recovery, main-window readiness,
 * UI failure reports and exit requests, plus the runtime event guard on the
 * exit prompt channel and the unguarded exit settling channel, all against the injectable in-memory
 * `TauriBridge` without mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import {
  EXIT_PROMPT_EVENT,
  EXIT_SETTLING_EVENT,
  type RuntimeExitSummary,
} from "@pamu/contracts";
import { createAppLifecycleCommands } from "@/agent/tauri/host/appLifecycleCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createAppLifecycleCommands", () => {
  test("sends lifecycle command names and payloads for UI failure and main-window readiness", async () => {
    const fake = createFakeTauriBridge();
    const commands = createAppLifecycleCommands(fake.bridge);
    await commands.reportUiFailure("render");
    await commands.notifyMainWindowReady();

    expect(fake.invokes).toEqual([
      {
        command: "report_ui_failure",
        args: { kind: "render" },
      },
      {
        command: "main_window_ready",
        args: undefined,
      },
    ]);
  });

  test("sends the exact host command names for startup recovery and exit request commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createAppLifecycleCommands(fake.bridge);

    await commands.getStartupRecovery();
    await commands.requestAppExit();
    await commands.cancelAppExit();
    await commands.confirmAppExit();

    expect(fake.invokes).toEqual([
      { command: "shell_startup_recovery", args: undefined },
      { command: "shell_request_exit", args: undefined },
      { command: "shell_cancel_exit", args: undefined },
      { command: "shell_confirm_exit", args: undefined },
    ]);
  });

  test("guards the exit prompt channel and relays every exit settling notice", async () => {
    const fake = createFakeTauriBridge();
    const commands = createAppLifecycleCommands(fake.bridge);

    const exitPrompts: RuntimeExitSummary[] = [];
    let settlingCount = 0;

    const unlisteners = await Promise.all([
      commands.subscribeExitPrompt((ev) => exitPrompts.push(ev)),
      commands.subscribeExitSettling(() => {
        settlingCount += 1;
      }),
    ]);

    // Malformed payloads (including invalid activeWorktreeCreations) are ignored safely without invoking callbacks.
    fake.emit(EXIT_PROMPT_EVENT, { shuttingDown: "no" });
    fake.emit(EXIT_PROMPT_EVENT, {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      activeCompactions: [],
      activeWorktreeCreations: [{ operationId: 123 }],

      activeCheckpointRestores: [],
      activeGitDeliveries: [],
      activeTerminals: [],
      activeLocalGitWrites: [],
      activeMcpToolCalls: [],
      activeInstallerTasks: [],
      activeMcpServers: 0,
    });
    expect(exitPrompts).toEqual([]);
    expect(settlingCount).toBe(0);

    // Valid payloads (with or without activeWorktreeCreations) are delivered verbatim.
    const validExit: RuntimeExitSummary = {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      activeWorktreeCreations: [
        {
          operationId: "op-1",
          workspaceId: "ws-1",
          workspaceName: "pamu",
          branchName: "pamu/12345678",
          worktreePath: "/wt/12345678/pamu",
        },
      ],
      activeGitDeliveries: [],
      activeCompactions: [],

      activeCheckpointRestores: [],
      activeTerminals: [],
      activeLocalGitWrites: [],
      activeMcpToolCalls: [],
      activeInstallerTasks: [],
      activeMcpServers: 0,
    };
    fake.emit(EXIT_PROMPT_EVENT, validExit);
    fake.emit(EXIT_SETTLING_EVENT, null);

    expect(exitPrompts).toEqual([validExit]);
    expect(settlingCount).toBe(1);

    for (const unlisten of unlisteners) {
      unlisten();
    }
    expect(fake.listenerCount(EXIT_PROMPT_EVENT)).toBe(0);
    expect(fake.listenerCount(EXIT_SETTLING_EVENT)).toBe(0);
  });
});
