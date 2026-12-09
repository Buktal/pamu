/**
 * Seam unit tests for the authentication command shard `createAuthCommands(bridge)` of the desktop adapter.
 * Verifies exact IPC command names and expanded payload shapes for the Antigravity login, logout, and
 * model refresh commands, plus the runtime event guards on the Antigravity auth and provider
 * credential change channels, all against the injectable in-memory `TauriBridge` without mocking
 * global modules.
 */
import { describe, expect, test } from "bun:test";
import {
  ANTIGRAVITY_AUTH_EVENT,
  type AntigravityAuthEvent,
  PROVIDER_AUTH_CHANGED_EVENT,
} from "@pamu/contracts";
import { createAuthCommands } from "@/agent/tauri/host/authCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createAuthCommands", () => {
  test("sends exact command names and expanded payloads for login, logout, and model refresh commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createAuthCommands(fake.bridge);

    await commands.startAntigravityLogin("antigravity");
    await commands.refreshAntigravityModels({
      instanceId: "antigravity",
      workspacePath: "/repo/pamu",
    });
    await commands.cancelAntigravityLogin("antigravity");
    await commands.logoutAntigravity("antigravity");

    expect(fake.invokes).toEqual([
      {
        command: "antigravity_start_login",
        args: { instanceId: "antigravity" },
      },
      {
        command: "antigravity_refresh_models",
        args: { instanceId: "antigravity", workspacePath: "/repo/pamu" },
      },
      {
        command: "antigravity_cancel_login",
        args: { instanceId: "antigravity" },
      },
      { command: "antigravity_logout", args: { instanceId: "antigravity" } },
    ]);
  });

  test("guards the Antigravity auth and provider credential change channels, dropping malformed payloads and forwarding valid ones", async () => {
    const fake = createFakeTauriBridge();
    const commands = createAuthCommands(fake.bridge);

    const antigravityEvents: AntigravityAuthEvent[] = [];
    const authChangedEvents: unknown[] = [];

    const unlisteners = await Promise.all([
      commands.subscribeAntigravityAuthEvents((ev) =>
        antigravityEvents.push(ev),
      ),
      commands.subscribeProviderAuthChanged((ev) => authChangedEvents.push(ev)),
    ]);

    // Malformed payloads are ignored safely without invoking callbacks.
    fake.emit(ANTIGRAVITY_AUTH_EVENT, { type: "authUrl", instanceId: "a" });
    fake.emit(PROVIDER_AUTH_CHANGED_EVENT, { instanceId: 123 });

    expect(antigravityEvents).toEqual([]);
    expect(authChangedEvents).toEqual([]);

    // Valid payloads are delivered verbatim.
    const validAuth: AntigravityAuthEvent = {
      type: "started",
      instanceId: "antigravity",
    };
    const validAuthChanged = { instanceId: "codex", driver: "codex" };

    fake.emit(ANTIGRAVITY_AUTH_EVENT, validAuth);
    fake.emit(PROVIDER_AUTH_CHANGED_EVENT, validAuthChanged);

    expect(antigravityEvents).toEqual([validAuth]);
    expect(authChangedEvents).toEqual([validAuthChanged]);

    for (const unlisten of unlisteners) {
      unlisten();
    }
    expect(fake.listenerCount(ANTIGRAVITY_AUTH_EVENT)).toBe(0);
    expect(fake.listenerCount(PROVIDER_AUTH_CHANGED_EVENT)).toBe(0);
  });
});
