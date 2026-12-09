/**
 * Behavior tests for the Antigravity auth facade, event payload runtime guards,
 * and scoped ShellTransport command/event delegation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { AntigravityAuthEvent } from "@pamu/contracts";
import {
  cancelAntigravityLogin,
  isAntigravityAuthEvent,
  logoutAntigravity,
  refreshAntigravityModels,
  startAntigravityLogin,
  subscribeAntigravityAuthEvents,
} from "@/agent/antigravityAuth";
import {
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "../support/transportHarness";

afterEach(() => {
  resetTestTransports();
});

describe("antigravityAuth facade & type guards", () => {
  test("validates all tagged AntigravityAuthEvent variants and rejects malformed payloads", () => {
    expect(
      isAntigravityAuthEvent({ type: "started", instanceId: "antigravity" }),
    ).toBe(true);
    expect(
      isAntigravityAuthEvent({
        type: "authUrl",
        instanceId: "antigravity",
        url: "https://accounts.google.com/o/oauth2/v2/auth",
      }),
    ).toBe(true);
    expect(
      isAntigravityAuthEvent({
        type: "hint",
        instanceId: "antigravity",
        code: "connectivity",
        message: "Waiting for Google",
      }),
    ).toBe(true);
    expect(
      isAntigravityAuthEvent({
        type: "completed",
        instanceId: "antigravity",
        auth: {
          status: "authenticated",
          label: "Google Account",
          account: "dev@example.com",
        },
      }),
    ).toBe(true);
    expect(
      isAntigravityAuthEvent({ type: "cancelled", instanceId: "antigravity" }),
    ).toBe(true);
    expect(
      isAntigravityAuthEvent({
        type: "failed",
        instanceId: "antigravity",
        reason: "Timed out",
      }),
    ).toBe(true);

    expect(isAntigravityAuthEvent(null)).toBe(false);
    expect(
      isAntigravityAuthEvent({ type: "authUrl", instanceId: "antigravity" }),
    ).toBe(false);
    expect(
      isAntigravityAuthEvent({
        type: "completed",
        instanceId: "antigravity",
        auth: { status: "bogus" },
      }),
    ).toBe(false);
    expect(
      isAntigravityAuthEvent({ type: "unknown", instanceId: "antigravity" }),
    ).toBe(false);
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
