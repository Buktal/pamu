/**
 * Seam unit tests for the provider command shard `createProviderCommands(bridge)` of the desktop adapter.
 * Verifies exact `agent_*` Rust IPC command names and expanded payload shapes for provider probing and
 * catalog lookups against the injectable in-memory `TauriBridge` without mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import { createProviderCommands } from "@/agent/tauri/runtime/providerCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createProviderCommands", () => {
  test("sends exact command names and expanded payloads for provider probe and catalog commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createProviderCommands(fake.bridge);
    const settings = {
      provider: "claude",
      executablePath: null,
      serverUrl: null,
    };

    await commands.probeProviderInstance("claude");
    await commands.listProviderCatalog({
      settings,
      workspacePath: "/repo/pamu",
    });

    expect(fake.invokes).toEqual([
      { command: "agent_probe_instance", args: { instanceId: "claude" } },
      {
        command: "agent_list_provider_catalog",
        args: { settings, workspacePath: "/repo/pamu", forceRefresh: false },
      },
    ]);
  });
});
