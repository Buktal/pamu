/**
 * Turn command shard of the Tauri desktop adapter Runtime side.
 * Maps turn submission, interaction replies, interruption, snapshots, history pages, item detail,
 * and the per-thread streaming Channel onto their `agent_*` Rust IPC commands through the injectable
 * `TauriBridge`.
 */
import type {
  StreamMessage,
  ThreadHistoryPage,
  ThreadSnapshot,
  TurnItemDetail,
} from "@pamu/contracts";
import type { AgentTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Turn submission, interaction, history, and streaming subscription commands of the Runtime seam. */
export type TurnCommands = Pick<
  AgentTransport,
  | "sendTurn"
  | "respondInteraction"
  | "interruptTurn"
  | "fetchThreadSnapshot"
  | "getThreadHistoryPage"
  | "getThreadHistoryAroundTurn"
  | "getTurnItemDetail"
  | "subscribeThread"
>;

// Creates the turn command shard bound to `bridge`.
export function createTurnCommands(bridge: TauriBridge): TurnCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Submits one user turn with a caller-generated idempotent turnId to prevent duplicate execution.
    sendTurn: async (params) => {
      await invoke("agent_send", {
        threadId: params.threadId,
        turnId: params.turnId,
        prompt: params.prompt,
        input: params.input ?? null,
      });
    },
    // Submits a user reply (choice, answers, or dismiss) to a pending interaction request.
    respondInteraction: async (params) => {
      await invoke("agent_respond", {
        threadId: params.threadId,
        requestId: params.requestId,
        reply: params.reply,
      });
    },
    // Requests cancellation of the currently active turn and closes its pending interaction cards.
    interruptTurn: async (params) => {
      await invoke("agent_interrupt", {
        threadId: params.threadId,
        turnId: params.turnId,
      });
    },
    // Fetches an authoritative sequenced snapshot for gap recovery or initial hydration.
    fetchThreadSnapshot: (threadId) =>
      invoke<ThreadSnapshot>("agent_snapshot", { threadId }),
    // Fetches one bounded historical page strictly older or newer than cursor for a thread.
    getThreadHistoryPage: (params) =>
      invoke<ThreadHistoryPage>("agent_get_thread_history_page", {
        threadId: params.threadId,
        cursor: params.cursor,
        direction: params.direction,
      }),
    // Fetches a bounded contiguous history window centered on turnId for cross-page search jumps.
    getThreadHistoryAroundTurn: (params) =>
      invoke<ThreadHistoryPage>("agent_get_thread_history_around_turn", {
        threadId: params.threadId,
        turnId: params.turnId,
      }),
    // Fetches the full retained payload (up to 64 KiB / 32 KiB) of one historical reasoning or tool item on demand.
    getTurnItemDetail: (params) =>
      invoke<TurnItemDetail>("agent_get_turn_item_detail", {
        threadId: params.threadId,
        turnId: params.turnId,
        itemId: params.itemId,
      }),
    // Opens a live subscription for a thread and guarantees cleanup via the returned handle.
    subscribeThread: async (threadId, onMessage) => {
      const subscriptionId = bridge.randomUUID();
      let closed = false;
      const channel = bridge.createChannel<StreamMessage>();
      // Forwards stream messages only while the subscription is open.
      channel.onmessage = (message) => {
        if (!closed) {
          onMessage(message);
        }
      };
      await invoke("agent_subscribe", {
        threadId,
        subscriptionId,
        events: channel,
      });
      return {
        subscriptionId,
        // Closes the subscription once and ignores a rejected `agent_unsubscribe`.
        async unsubscribe() {
          if (closed) return;
          closed = true;
          await invoke("agent_unsubscribe", { subscriptionId }).catch(() => {});
        },
      };
    },
  };
}
