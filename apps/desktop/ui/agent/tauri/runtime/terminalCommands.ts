/**
 * Terminal command shard of the Tauri desktop adapter Runtime side.
 * Maps integrated terminal session lifecycle and the streamed attachment Channel onto their
 * `agent_terminal_*` Rust IPC commands through the injectable `TauriBridge`.
 */
import type {
  TerminalSessionInfo,
  TerminalSnapshot,
  TerminalStreamEvent,
} from "@pamu/contracts";
import type { AgentTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Terminal session lifecycle and streamed attachment commands of the Runtime seam. */
export type TerminalCommands = Pick<
  AgentTransport,
  | "createTerminal"
  | "listTerminals"
  | "attachTerminal"
  | "writeTerminal"
  | "resizeTerminal"
  | "stopTerminal"
  | "restartTerminal"
  | "clearTerminal"
  | "closeTerminal"
>;

// Creates the terminal command shard bound to `bridge`.
export function createTerminalCommands(bridge: TauriBridge): TerminalCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Creates and spawns a new interactive PTY terminal session bound to a registered local workspace.
    createTerminal: (input) =>
      invoke<TerminalSessionInfo>("agent_terminal_create", { input }),
    // Lists all open terminal sessions (optionally filtered to one workspace and/or worktree).
    listTerminals: (workspaceId, worktreePath) =>
      invoke<TerminalSessionInfo[]>("agent_terminal_list", {
        workspaceId: workspaceId ?? null,
        worktreePath: worktreePath ?? null,
      }),
    // Attaches a live bounded event stream to one terminal session and returns its initial tail snapshot + detach handle.
    attachTerminal: async (terminalId, onEvent) => {
      const subscriptionId = bridge.randomUUID();
      let closed = false;
      const channel = bridge.createChannel<TerminalStreamEvent>();
      channel.onmessage = (event) => {
        if (closed) return;
        onEvent(event);
      };
      let snapshot: TerminalSnapshot;
      try {
        snapshot = await invoke<TerminalSnapshot>("agent_terminal_attach", {
          terminalId,
          subscriptionId,
          events: channel,
        });
      } catch (error) {
        closed = true;
        throw error;
      }
      return {
        subscriptionId,
        snapshot,
        // Detaches once and ignores a rejected `agent_terminal_detach`.
        async detach() {
          if (closed) return;
          closed = true;
          await invoke("agent_terminal_detach", {
            terminalId,
            subscriptionId,
          }).catch(() => {});
        },
      };
    },
    // Writes validated UTF-8 input (<= 64 KiB) to a running terminal session.
    writeTerminal: async (params) => {
      await invoke("agent_terminal_write", {
        terminalId: params.terminalId,
        data: params.data,
      });
    },
    // Resizes an open terminal session's PTY grid dimensions.
    resizeTerminal: (params) =>
      invoke<TerminalSessionInfo>("agent_terminal_resize", {
        terminalId: params.terminalId,
        cols: params.cols,
        rows: params.rows,
      }),
    // Gracefully stops a running terminal session and force-reclaims its process tree on timeout.
    stopTerminal: (terminalId) =>
      invoke<TerminalSessionInfo>("agent_terminal_stop", {
        terminalId,
      }),
    // Restarts a terminal session in place using the latest resolved shell configuration.
    restartTerminal: (terminalId) =>
      invoke<TerminalSessionInfo>("agent_terminal_restart", {
        terminalId,
      }),
    // Clears the in-memory scrollback history for one terminal session.
    clearTerminal: async (terminalId) => {
      await invoke("agent_terminal_clear", { terminalId });
    },
    // Terminates and removes one terminal session, reclaiming its full OS process tree.
    closeTerminal: async (terminalId) => {
      await invoke("agent_terminal_close", { terminalId });
    },
  };
}
