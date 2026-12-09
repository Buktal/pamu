/**
 * Attachment command shard of the Tauri desktop adapter Runtime side.
 * Maps turn attachment staging, cancellation, and bounded image previews onto their `agent_*` Rust
 * IPC commands through the injectable `TauriBridge`.
 */
import type { StagedAttachment } from "@pamu/contracts";
import type { AgentTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Turn attachment staging, cancellation, and preview commands of the Runtime seam. */
export type AttachmentCommands = Pick<
  AgentTransport,
  "stageAttachment" | "cancelStagedAttachment" | "getAttachmentPreview"
>;

// Creates the attachment command shard bound to `bridge`.
export function createAttachmentCommands(
  bridge: TauriBridge,
): AttachmentCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Phase-1 attachment staging into the managed `attachments/staged/` directory.
    stageAttachment: (params) =>
      invoke<StagedAttachment>("agent_stage_attachment", {
        scopeKey: params.scopeKey,
        stagingId: params.stagingId ?? null,
        input: params.input,
      }),
    // Aborts an in-flight attachment staging operation or removes an already-staged pending file.
    cancelStagedAttachment: async (attachmentId) => {
      await invoke("agent_cancel_staged_attachment", { attachmentId });
    },
    // Fetches a bounded base64 `data:` image preview URL for a staged or claimed attachment.
    getAttachmentPreview: (params) =>
      invoke<string | null>("agent_get_attachment_preview", {
        threadId: params.threadId,
        attachmentId: params.attachmentId,
      }),
  };
}
