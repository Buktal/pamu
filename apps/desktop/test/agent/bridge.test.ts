/**
 * Behavior and boundary tests for the single typed Tauri IPC bridge (`ui/agent/bridge.ts`)
 * and its direct public facades (`client.ts`, `shell.ts`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  EXIT_PROMPT_EVENT,
  GIT_CHANGED_EVENT,
  commands as ipcCommands,
  MENU_ACTION_EVENT,
  NOTIFICATION_CLICKED_EVENT,
  type NotificationClickedEvent,
  RUNTIME_THREAD_ACTIVITY_EVENT,
  type StreamMessage,
  type TerminalSnapshot,
  type TerminalStreamEvent,
  type ThreadActivityEvent,
} from "@pamu/contracts";
import {
  installFakeTauriBridge,
  resetTauriBridge,
} from "#test/support/fakeTauriBridge";
import { resetTestTransports } from "#test/support/transportHarness";
import {
  isDesktopHost,
  listenEvent,
  type TauriChannel,
  unwrapCommand,
} from "@/agent/bridge";
import {
  attachTerminal,
  getThreadHistoryPage,
  listArchivedThreads,
  onGitChanged,
  sendTurn,
  setThreadExecutionSettings,
  subscribeThread,
} from "@/agent/client";
import { CommandFailure } from "@/agent/errors";
import {
  closeWindow,
  minimizeWindow,
  openExternalUrl,
  requestUnfocusedAttention,
  subscribeDragDrop,
  subscribeExitPrompt,
  subscribeMenuActions,
  subscribeNotificationClicked,
  subscribeThreadActivity,
  subscribeWindowMaximized,
  toggleMaximizeWindow,
  type WindowDragDropEvent,
} from "@/agent/shell";

afterEach(() => {
  resetTauriBridge();
  resetTestTransports();
});

// Recursively walks production UI source files under `dir` and returns relative POSIX paths.
function walkUiFiles(dir: string, root: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkUiFiles(full, root, out);
      continue;
    }
    if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      out.push(relative(root, full).replace(/\\/g, "/"));
    }
  }
}

describe("ui/agent/bridge.ts single typed IPC boundary", () => {
  test("is the sole production module importing @tauri-apps/api/*", () => {
    const uiRoot = join(import.meta.dir, "..", "..", "ui");
    const files: string[] = [];
    walkUiFiles(uiRoot, uiRoot, files);
    const importers = files.filter((relPath) =>
      readFileSync(join(uiRoot, relPath), "utf8").includes("@tauri-apps/api"),
    );
    expect(importers).toEqual(["agent/bridge.ts"]);
  });

  test("decodes every command rejection once into CommandFailure and respects host detection", async () => {
    const fake = installFakeTauriBridge({
      isTauri: false,
      handlers: {
        agent_threads: () => {
          throw {
            code: "workspace_not_found",
            message: "missing workspace",
            errorId: "err-42",
          };
        },
      },
    });

    expect(isDesktopHost()).toBe(false);
    let caught: unknown = null;
    try {
      await unwrapCommand(() => ipcCommands.agentThreads());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CommandFailure);
    expect((caught as CommandFailure).code).toBe("workspace_not_found");
    expect((caught as CommandFailure).errorId).toBe("err-42");
    expect(fake.invokes).toEqual([
      { command: "agent_threads", args: undefined },
    ]);
  });

  test("forwards typed host events via listenEvent and stops after unlisten", async () => {
    const fake = installFakeTauriBridge();
    const actions: string[] = [];
    const unlisten = await listenEvent(MENU_ACTION_EVENT, (action) => {
      actions.push(action);
    });

    fake.emit(MENU_ACTION_EVENT, "new_thread");
    expect(actions).toEqual(["new_thread"]);
    expect(fake.listenerCount(MENU_ACTION_EVENT)).toBe(1);

    unlisten();
    fake.emit(MENU_ACTION_EVENT, "open_settings");
    expect(actions).toEqual(["new_thread"]);
    expect(fake.listenerCount(MENU_ACTION_EVENT)).toBe(0);
  });

  test("maps key runtime commands, argument defaults, and double-option patches accurately", async () => {
    const fake = installFakeTauriBridge();

    await listArchivedThreads();
    await getThreadHistoryPage({ threadId: "t-1", cursor: "turn-5" });
    await setThreadExecutionSettings({
      threadId: "t-1",
      modelId: null,
    });
    await sendTurn({
      threadId: "t-1",
      turnId: "turn-6",
      prompt: "hello",
    });

    expect(fake.invokes).toEqual([
      {
        command: "agent_archived_threads",
        args: { query: { workspaceId: null, query: null, sort: "updatedAt" } },
      },
      {
        command: "agent_get_thread_history_page",
        args: { threadId: "t-1", cursor: "turn-5", direction: "older" },
      },
      {
        command: "agent_set_thread_execution_settings",
        args: { threadId: "t-1", patch: { modelId: null } },
      },
      {
        command: "agent_send",
        args: {
          threadId: "t-1",
          turnId: "turn-6",
          prompt: "hello",
          input: null,
        },
      },
    ]);
  });

  test("wires thread and terminal channels with idempotent cleanup and suppresses post-close events", async () => {
    const channels: {
      thread?: TauriChannel<StreamMessage>;
      terminal?: TauriChannel<TerminalStreamEvent>;
    } = {};
    const mockSnapshot = {
      session: { id: "term-1" },
      chunks: [],
    } as unknown as TerminalSnapshot;

    const fake = installFakeTauriBridge({
      handlers: {
        agent_subscribe: (args) => {
          channels.thread = args?.events as TauriChannel<StreamMessage>;
        },
        agent_unsubscribe: () => Promise.reject(new Error("already gone")),
        agent_terminal_attach: (args) => {
          channels.terminal = args?.events as TauriChannel<TerminalStreamEvent>;
          return mockSnapshot;
        },
        agent_terminal_detach: () => Promise.reject(new Error("already gone")),
      },
    });

    const threadEvents: StreamMessage[] = [];
    const sub = await subscribeThread("t-1", (msg) => threadEvents.push(msg));
    expect(sub.subscriptionId).toBe("sub-1");
    channels.thread?.onmessage({
      type: "turnStarted",
    } as unknown as StreamMessage);
    expect(threadEvents).toHaveLength(1);

    await sub.unsubscribe();
    await sub.unsubscribe();
    channels.thread?.onmessage({
      type: "turnStarted",
    } as unknown as StreamMessage);
    expect(threadEvents).toHaveLength(1);

    const terminalEvents: TerminalStreamEvent[] = [];
    const term = await attachTerminal("term-1", (ev) =>
      terminalEvents.push(ev),
    );
    expect(term.subscriptionId).toBe("sub-2");
    expect(term.snapshot).toBe(mockSnapshot);
    channels.terminal?.onmessage({
      type: "output",
    } as unknown as TerminalStreamEvent);
    expect(terminalEvents).toHaveLength(1);

    await term.detach();
    await term.detach();
    channels.terminal?.onmessage({
      type: "output",
    } as unknown as TerminalStreamEvent);
    expect(terminalEvents).toHaveLength(1);

    expect(fake.invokes.map((entry) => entry.command)).toEqual([
      "agent_subscribe",
      "agent_unsubscribe",
      "agent_terminal_attach",
      "agent_terminal_detach",
    ]);
  });

  test("wires window controls, drag-drop normalization, shell events, and external URL guard", async () => {
    const fake = installFakeTauriBridge({ initialMaximized: false });

    await minimizeWindow();
    expect(await toggleMaximizeWindow()).toBe(true);
    await closeWindow();
    expect(fake.windowCalls).toEqual(["minimize", "toggleMaximize", "close"]);

    const maximizedStates: boolean[] = [];
    const unlistenResize = await subscribeWindowMaximized((next) =>
      maximizedStates.push(next),
    );
    fake.setMaximized(false);
    await fake.emitResize();
    unlistenResize();
    expect(maximizedStates).toEqual([true, false]);

    const drops: WindowDragDropEvent[] = [];
    const unlistenDrop = await subscribeDragDrop((ev) => drops.push(ev));
    fake.emitDragDrop({
      payload: { type: "over", position: { x: 10, y: 20 } },
    });
    fake.emitDragDrop({
      payload: { type: "drop", paths: ["/a.txt"], position: { x: 10, y: 20 } },
    });
    fake.emitDragDrop({ payload: { type: "leave" } });
    unlistenDrop();
    expect(drops).toEqual([
      { type: "over", paths: [], position: { x: 10, y: 20 } },
      { type: "drop", paths: ["/a.txt"], position: { x: 10, y: 20 } },
      { type: "leave" },
    ]);

    const received: string[] = [];
    const activityEvents: ThreadActivityEvent[] = [];
    const clickEvents: NotificationClickedEvent[] = [];
    const unMenu = await subscribeMenuActions((a) => received.push(a));
    const unExit = await subscribeExitPrompt(() => received.push("exit"));
    const unGit = await onGitChanged(() => received.push("git"));
    const unActivity = await subscribeThreadActivity((ev) =>
      activityEvents.push(ev),
    );
    const unClicked = await subscribeNotificationClicked((ev) =>
      clickEvents.push(ev),
    );
    fake.emit(MENU_ACTION_EVENT, "toggle_sidebar");
    fake.emit(EXIT_PROMPT_EVENT, { shuttingDown: false });
    fake.emit(GIT_CHANGED_EVENT, { workspaceId: "ws-1" });
    fake.emit(RUNTIME_THREAD_ACTIVITY_EVENT, {
      threadId: "t-1",
      workspaceId: "ws-1",
      turnId: "turn-1",
      status: "completed",
      hasPendingInteraction: false,
      completedAt: 1_700_000_000_000,
    });
    fake.emit(NOTIFICATION_CLICKED_EVENT, {
      threadId: "t-1",
      workspaceId: "ws-1",
    });
    unMenu();
    unExit();
    unGit();
    unActivity();
    unClicked();
    fake.emit(RUNTIME_THREAD_ACTIVITY_EVENT, {
      threadId: "t-1",
      workspaceId: "ws-1",
      turnId: "turn-2",
      status: "running",
      hasPendingInteraction: false,
      completedAt: null,
    });
    fake.emit(NOTIFICATION_CLICKED_EVENT, {
      threadId: "t-1",
      workspaceId: null,
    });
    expect(received).toEqual(["toggle_sidebar", "exit", "git"]);
    expect(activityEvents).toEqual([
      {
        threadId: "t-1",
        workspaceId: "ws-1",
        turnId: "turn-1",
        status: "completed",
        hasPendingInteraction: false,
        completedAt: 1_700_000_000_000,
      },
    ]);
    expect(clickEvents).toEqual([{ threadId: "t-1", workspaceId: "ws-1" }]);

    await expect(openExternalUrl("javascript:alert(1)")).rejects.toThrow(
      "Unsupported external URL protocol",
    );
    await openExternalUrl("https://example.com/docs");
    await requestUnfocusedAttention(true, {
      title: "Approval needed",
      body: "Session X awaits input",
      threadId: "t-1",
      workspaceId: "ws-1",
    });
    await requestUnfocusedAttention(false);
    expect(fake.invokes).toEqual([
      {
        command: "shell_open_external_url",
        args: { url: "https://example.com/docs" },
      },
      {
        command: "shell_request_unfocused_attention",
        args: {
          critical: true,
          title: "Approval needed",
          body: "Session X awaits input",
          threadId: "t-1",
          workspaceId: "ws-1",
        },
      },
      {
        command: "shell_request_unfocused_attention",
        args: {
          critical: false,
          title: null,
          body: null,
          threadId: null,
          workspaceId: null,
        },
      },
    ]);
  });
});
