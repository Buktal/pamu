/**
 * Behavior tests for the Antigravity auth facade, typed Tauri IPC commands/events,
 * and scoped ShellTransport delegation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  ANTIGRAVITY_AUTH_EVENT,
  type AntigravityAuthEvent,
} from "@pamu/contracts";
import {
  installFakeTauriBridge,
  resetTauriBridge,
} from "#test/support/fakeTauriBridge";
import {
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  cancelAntigravityLogin,
  logoutAntigravity,
  refreshAntigravityModels,
  startAntigravityLogin,
  subscribeAntigravityAuthEvents,
} from "@/agent/antigravityAuth";

afterEach(() => {
  resetTauriBridge();
  resetTestTransports();
});

describe("antigravityAuth facade", () => {
  test("maps all Antigravity auth commands and event subscription onto exact IPC names", async () => {
    const fake = installFakeTauriBridge();
    const received: AntigravityAuthEvent[] = [];
    const unlisten = await subscribeAntigravityAuthEvents((ev) => {
      received.push(ev);
    });

    await startAntigravityLogin("antigravity");
    await cancelAntigravityLogin("antigravity");
    await logoutAntigravity("antigravity");
    await refreshAntigravityModels({
      instanceId: "antigravity",
      workspacePath: "/repo/demo",
    });

    fake.emit(ANTIGRAVITY_AUTH_EVENT, {
      type: "started",
      instanceId: "antigravity",
    });
    unlisten();
    fake.emit(ANTIGRAVITY_AUTH_EVENT, {
      type: "cancelled",
      instanceId: "antigravity",
    });

    expect(received).toEqual([{ type: "started", instanceId: "antigravity" }]);
    expect(fake.invokes).toEqual([
      {
        command: "shell_antigravity_start_login",
        args: { instanceId: "antigravity" },
      },
      {
        command: "shell_antigravity_cancel_login",
        args: { instanceId: "antigravity" },
      },
      {
        command: "shell_antigravity_logout",
        args: { instanceId: "antigravity" },
      },
      {
        command: "shell_antigravity_refresh_models",
        args: { instanceId: "antigravity", workspacePath: "/repo/demo" },
      },
    ]);
  });

  test("routes login, cancel, logout, model refresh, and auth events through ShellTransport", async () => {
    const authEvents = createEventChannel<AntigravityAuthEvent>();
    installTestTransports({
      shell: {
        startAntigravityLogin: async (instanceId) => ({
          instanceId,
          started: true,
        }),
        cancelAntigravityLogin: async () => true,
        logoutAntigravity: async () => ({
          status: "unauthenticated",
          detail: null,
        }),
        refreshAntigravityModels: async () => ({
          models: [
            {
              id: "gemini-2.5-pro",
              displayName: "Gemini 2.5 Pro",
              description: null,
              supportsVision: true,
              effortLevels: ["low", "high"],
              defaultEffort: "high",
              contextWindow: null,
            },
          ],
          slashCommands: [],
          fetchedAt: 1_700_000_000_000,
          stale: false,
          error: null,
        }),
        subscribeAntigravityAuthEvents: authEvents.subscribe,
      },
    });

    const received: AntigravityAuthEvent[] = [];
    const unlisten = await subscribeAntigravityAuthEvents((ev) => {
      received.push(ev);
    });

    expect(await startAntigravityLogin("antigravity")).toEqual({
      instanceId: "antigravity",
      started: true,
    });
    authEvents.emit({ type: "started", instanceId: "antigravity" });
    expect(received).toEqual([{ type: "started", instanceId: "antigravity" }]);

    expect(await cancelAntigravityLogin("antigravity")).toBe(true);
    expect(
      (
        await refreshAntigravityModels({
          instanceId: "antigravity",
          workspacePath: "/repo/demo",
        })
      ).models,
    ).toHaveLength(1);
    expect(await logoutAntigravity("antigravity")).toEqual({
      status: "unauthenticated",
      detail: null,
    });

    unlisten();
    authEvents.emit({ type: "cancelled", instanceId: "antigravity" });
    expect(received).toHaveLength(1);
  });
});
