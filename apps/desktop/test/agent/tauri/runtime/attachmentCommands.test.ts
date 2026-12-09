/**
 * Seam unit tests for the attachment command shard `createAttachmentCommands(bridge)` of the desktop adapter.
 * Verifies exact `agent_*` Rust IPC command names and packed vs expanded payload shapes for attachment
 * staging against the injectable in-memory `TauriBridge` without mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import { createAttachmentCommands } from "@/agent/tauri/runtime/attachmentCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createAttachmentCommands", () => {
  test("sends exact command names and packed vs expanded argument shapes for attachment staging", async () => {
    const fake = createFakeTauriBridge();
    const commands = createAttachmentCommands(fake.bridge);

    await commands.stageAttachment({
      scopeKey: "scope-1",
      input: {
        kind: "localFile",
        path: "/repo/pamu/a.png",
        source: "picker",
      },
    });

    expect(fake.invokes).toEqual([
      {
        command: "agent_stage_attachment",
        args: {
          scopeKey: "scope-1",
          stagingId: null,
          input: {
            kind: "localFile",
            path: "/repo/pamu/a.png",
            source: "picker",
          },
        },
      },
    ]);
  });
});
