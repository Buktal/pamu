/**
 * Behavior tests for the Antigravity auth facade, typed Tauri IPC commands/events,
 * and scoped ShellTransport delegation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  ANTIGRAVITY_AUTH_EVENT,
  type AntigravityAuthEvent,
} from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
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
import {
  type AntigravityLoginPhase,
  createAntigravityAuthRunner,
} from "@/features/providers/status/useAntigravityAuth";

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

  test("discards stale async login, logout, and model refresh results after switching instanceId", async () => {
    let resolveStart!: (res: { instanceId: string; started: boolean }) => void;
    let rejectLogout!: (err: Error) => void;
    let resolveRefresh!: (res: {
      models: [];
      slashCommands: [];
      fetchedAt: number;
      stale: boolean;
      error: string | null;
    }) => void;

    installTestTransports({
      shell: {
        startAntigravityLogin: () =>
          new Promise((resolve) => {
            resolveStart = resolve;
          }),
        logoutAntigravity: () =>
          new Promise((_resolve, reject) => {
            rejectLogout = reject;
          }),
        refreshAntigravityModels: () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          }),
      },
    });

    let activeInstanceId = "ag-a";
    let phase: AntigravityLoginPhase = "idle";
    let error: string | null = null;
    let isLoggingOut = false;
    let isRefreshingModels = false;
    let refreshedModelCount: number | null = null;
    const authChangedIds: string[] = [];
    const queryClient = new QueryClient();

    const runnerA = createAntigravityAuthRunner({
      enabled: true,
      instanceId: "ag-a",
      workspacePath: "/repo/a",
      queryClient,
      onAuthChangedRef: {
        current: (id) => authChangedIds.push(id),
      },
      isCurrentInstance: (targetId) => activeInstanceId === targetId,
      isLoggingOut: false,
      isRefreshingModels: false,
      setPhase: (next) => {
        phase = next;
      },
      setAuthUrl: () => {},
      setHint: () => {},
      setError: (next) => {
        error = next;
      },
      setIsLoggingOut: (next) => {
        isLoggingOut = next;
      },
      setIsRefreshingModels: (next) => {
        isRefreshingModels = next;
      },
      setRefreshedModelCount: (next) => {
        refreshedModelCount = next;
      },
    });

    const pStart = runnerA.startLogin();
    const pLogout = runnerA.logout();
    const pRefresh = runnerA.refreshModels();

    // Switch active instance to ag-b and simulate effect reset before ag-a's IPC settles.
    activeInstanceId = "ag-b";
    phase = "idle";
    error = null;
    isLoggingOut = false;
    isRefreshingModels = false;
    refreshedModelCount = null;

    resolveStart({ instanceId: "ag-a", started: false });
    rejectLogout(new Error("ag-a logout failed"));
    resolveRefresh({
      models: [],
      slashCommands: [],
      fetchedAt: 100,
      stale: false,
      error: "ag-a refresh error",
    });
    await Promise.all([pStart, pLogout, pRefresh]);

    expect(phase).toBe("idle");
    expect(error).toBeNull();
    expect(isLoggingOut).toBe(false);
    expect(isRefreshingModels).toBe(false);
    expect(refreshedModelCount).toBeNull();
    expect(authChangedIds).toEqual([]);
  });
});
