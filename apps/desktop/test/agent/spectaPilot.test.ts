/**
 * End-to-end round-trip verification for the `tauri-specta` v2 pilot bindings
 * (`@pamu/contracts/specta-pilot`): argument serialization, `MainWindow` omission,
 * `u64`/`i64`/`usize` numeric fidelity, 8-arg command arity, `Channel<T>` streaming,
 * `Result<T, CommandFailureEnvelope>` error envelopes, and typed push events.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type CommandFailureEnvelope,
  commands,
  type DesktopUpdateState_Serialize,
  events,
  type MenuAction,
  type StreamMessage_Serialize,
  type TerminalSnapshot_Serialize,
  type TerminalStreamEvent_Serialize,
  type WorkspaceFilePreview_Serialize,
  type WorkspaceFileSearchResponse,
} from "@pamu/contracts/specta-pilot";
import { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";

/** Type guard verifying an unknown object exposes Tauri mock's `runCallback` dispatcher. */
function getMockRunCallback(): ((id: number, data: unknown) => void) | null {
  const win = Reflect.get(globalThis, "window");
  if (typeof win !== "object" || win === null) return null;
  const internals = Reflect.get(win, "__TAURI_INTERNALS__");
  if (typeof internals !== "object" || internals === null) return null;
  const runCallback = Reflect.get(internals, "runCallback");
  return typeof runCallback === "function"
    ? (id: number, data: unknown) => {
        Reflect.apply(runCallback, internals, [id, data]);
      }
    : null;
}

/** Invokes a Tauri Channel callback registered inside `@tauri-apps/api/core` mock internals. */
function deliverMockChannelMessage(
  channelArg: unknown,
  message: unknown,
): void {
  const token =
    channelArg instanceof Channel ? channelArg.toJSON() : String(channelArg);
  const match = /^__CHANNEL__:(\d+)$/.exec(token);
  if (!match) {
    throw new Error(`Expected serialized Tauri channel token, got: ${token}`);
  }
  const callbackId = Number(match[1]);
  const runCallback = getMockRunCallback();
  if (!runCallback) {
    throw new Error("Tauri mock internals `runCallback` is unavailable");
  }
  runCallback(callbackId, { message, index: 0 });
}

describe("tauri-specta v2 pilot bindings round-trip", () => {
  let installedWindowShim = false;

  beforeEach(() => {
    if (typeof Reflect.get(globalThis, "window") === "undefined") {
      Reflect.set(globalThis, "window", globalThis);
      installedWindowShim = true;
    }
  });

  afterEach(() => {
    clearMocks();
    if (installedWindowShim) {
      Reflect.deleteProperty(globalThis, "window");
      installedWindowShim = false;
    }
  });

  test("serializes arguments without MainWindow leakage and deserializes u64/usize responses", async () => {
    const calls: Array<{
      cmd: string;
      args: Record<string, unknown> | undefined;
    }> = [];

    mockIPC((cmd, args) => {
      calls.push({ cmd, args: args as Record<string, unknown> | undefined });
      if (cmd === "agent_search_workspace_files") {
        const response: WorkspaceFileSearchResponse = {
          query: "main",
          entries: [
            {
              relativePath: "src/main.rs",
              label: "main.rs",
              kind: "file",
            },
          ],
          truncated: false,
          rescanned: true,
        };
        return response;
      }
      if (cmd === "agent_read_workspace_file_preview") {
        const preview: WorkspaceFilePreview_Serialize = {
          kind: "text",
          relativePath: "large.log",
          content: "preview head",
          byteLength: 8_388_608,
          lineCount: 1,
          truncated: true,
          limitBytes: 8_388_608,
          extension: "log",
        };
        return preview;
      }
      if (cmd === "shell_open_in_external_editor") {
        return null;
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const searchResult = await commands.agentSearchWorkspaceFiles(
      "00000000-0000-0000-0000-000000000001",
      "main",
      true,
      50,
      null,
    );
    expect(searchResult.status).toBe("ok");
    if (searchResult.status === "ok") {
      expect(searchResult.data.entries).toHaveLength(1);
      expect(searchResult.data.entries[0]?.relativePath).toBe("src/main.rs");
    }

    const previewResult = await commands.agentReadWorkspaceFilePreview(
      "00000000-0000-0000-0000-000000000001",
      "large.log",
      null,
    );
    expect(previewResult.status).toBe("ok");
    if (previewResult.status === "ok") {
      expect(previewResult.data.kind).toBe("text");
      if (previewResult.data.kind === "text") {
        expect(previewResult.data.byteLength).toBe(8_388_608);
      }
    }

    // 8-parameter Rust command (`main: MainWindow` + 2x `State` stripped -> 5 frontend args).
    const editorResult = await commands.shellOpenInExternalEditor(
      "00000000-0000-0000-0000-000000000001",
      "src/main.rs",
      42,
      null,
      null,
    );
    expect(editorResult).toEqual({ status: "ok", data: null });

    expect(calls.map((c) => c.cmd)).toEqual([
      "agent_search_workspace_files",
      "agent_read_workspace_file_preview",
      "shell_open_in_external_editor",
    ]);
    for (const call of calls) {
      expect(call.args).not.toHaveProperty("main");
      expect(call.args).not.toHaveProperty("_main");
    }
    expect(calls[2]?.args).toEqual({
      workspaceId: "00000000-0000-0000-0000-000000000001",
      relativePath: "src/main.rs",
      line: 42,
      worktreePath: null,
      userExtensionPath: null,
    });
  });

  test("returns typed CommandFailureEnvelope in error result without throwing", async () => {
    const wireError: CommandFailureEnvelope = {
      code: "updater_unavailable",
      errorId: "11111111-2222-3333-4444-555555555555",
      message: "更新服务尚未初始化",
    };

    mockIPC((cmd) => {
      if (cmd === "shell_get_update_state") {
        return Promise.reject(wireError);
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const result = await commands.shellGetUpdateState();
    expect(result).toEqual({
      status: "error",
      error: wireError,
    });
  });

  test("streams typed frames across both Channel<T> commands", async () => {
    const receivedTerminalFrames: TerminalStreamEvent_Serialize[] = [];
    const receivedThreadFrames: StreamMessage_Serialize[] = [];

    mockIPC((cmd, args) => {
      const payload = args as Record<string, unknown>;
      if (cmd === "agent_terminal_attach") {
        const snapshot: TerminalSnapshot_Serialize = {
          session: {
            terminalId: String(payload.terminalId),
            workspaceId: "00000000-0000-0000-0000-000000000001",
            worktreePath: null,
            executionRootKey: "00000000-0000-0000-0000-000000000001",
            cwd: "/workspace",
            shell: "pwsh",
            label: "Terminal 1",
            status: "running",
            pid: 4242,
            exitCode: null,
            exitSignal: null,
            cols: 120,
            rows: 36,
            error: null,
            createdAt: 1_764_315_900_000,
            updatedAt: 1_764_315_900_100,
          },
          seq: 2,
          scrollback: "ready\n",
          truncated: false,
        };
        deliverMockChannelMessage(payload.events, {
          type: "snapshot",
          snapshot,
        } satisfies TerminalStreamEvent_Serialize);
        return snapshot;
      }
      if (cmd === "agent_subscribe") {
        deliverMockChannelMessage(payload.events, {
          type: "event",
          seq: 1,
          change: {
            type: "textDelta",
            turnId: "00000000-0000-0000-0000-000000000099",
            itemId: "item-1",
            text: "hello from pilot",
          },
        } satisfies StreamMessage_Serialize);
        return null;
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const terminalChannel = new Channel<TerminalStreamEvent_Serialize>();
    terminalChannel.onmessage = (frame) => {
      receivedTerminalFrames.push(frame);
    };
    const attachResult = await commands.agentTerminalAttach(
      "00000000-0000-0000-0000-000000000010",
      "00000000-0000-0000-0000-000000000011",
      terminalChannel,
    );
    expect(attachResult.status).toBe("ok");
    if (attachResult.status === "ok") {
      expect(attachResult.data.seq).toBe(2);
    }
    expect(receivedTerminalFrames).toHaveLength(1);
    expect(receivedTerminalFrames[0]?.type).toBe("snapshot");

    const threadChannel = new Channel<StreamMessage_Serialize>();
    threadChannel.onmessage = (frame) => {
      receivedThreadFrames.push(frame);
    };
    const subscribeResult = await commands.agentSubscribe(
      "00000000-0000-0000-0000-000000000020",
      "00000000-0000-0000-0000-000000000021",
      threadChannel,
    );
    expect(subscribeResult).toEqual({ status: "ok", data: null });
    expect(receivedThreadFrames).toHaveLength(1);
    expect(receivedThreadFrames[0]?.type).toBe("event");
  });

  test("delivers typed backend push events via generated events helpers", async () => {
    mockIPC(() => undefined, { shouldMockEvents: true });

    const seenStates: DesktopUpdateState_Serialize[] = [];
    const seenMenus: MenuAction[] = [];

    const unlistenUpdater = await events.pamuUpdaterState.listen((event) => {
      seenStates.push(event.payload);
    });
    const unlistenMenu = await events.pamuMenuAction.listen((event) => {
      seenMenus.push(event.payload);
    });

    const sampleState: DesktopUpdateState_Serialize = {
      status: "downloading",
      currentVersion: "0.1.0",
      availableVersion: "0.2.0",
      downloadedVersion: null,
      releaseNotes: "Pilot notes",
      releaseDate: "2026-12-22T00:00:00Z",
      downloadUrl: null,
      inAppUpdateSupported: true,
      packagingKind: "nsis",
      checkedAt: "2026-12-22T00:00:00Z",
      downloadProgress: {
        downloadedBytes: 1_048_576,
        totalBytes: 10_485_760,
        percent: 10,
      },
      message: null,
      errorContext: null,
      errorId: null,
      canRetry: false,
      endpointOverridden: false,
    };

    await events.pamuUpdaterState.emit(sampleState);
    await events.pamuMenuAction.emit("open-settings");

    unlistenUpdater();
    unlistenMenu();

    expect(seenStates).toEqual([sampleState]);
    expect(seenMenus).toEqual(["open-settings"]);
  });
});
