/**
 * Behavior tests for the frontend installer facade, runtime progress event validation,
 * and scoped ShellTransport delegation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  InstallerSnapshot,
  ProviderInstallProgressEvent,
} from "@pamu/contracts";
import {
  getProviderInstallStatus,
  inspectProviderInstallPlan,
  isProviderInstallProgressEvent,
  isTerminalInstallStage,
  startProviderInstall,
  subscribeProviderInstallProgress,
} from "@/agent/installer";
import {
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "../support/transportHarness";

afterEach(() => {
  resetTestTransports();
});

describe("provider installer facade", () => {
  test("validates well-formed progress events and rejects malformed payloads", () => {
    const valid: ProviderInstallProgressEvent = {
      taskId: "task-1",
      driver: "claude",
      instanceId: "claude",
      action: "upgrade",
      stage: "failed",
      message: "Managed by Nix",
      error: "Managed by Nix",
      manualFallback: {
        manager: "Nix",
        command: "nix profile upgrade 'claude'",
        reason: "Managed by Nix",
      },
      refreshedStatus: null,
      timestampMs: 1700000000000,
    };

    expect(isProviderInstallProgressEvent(valid)).toBe(true);
    expect(isProviderInstallProgressEvent(null)).toBe(false);
    expect(isProviderInstallProgressEvent({ ...valid, stage: "unknown" })).toBe(
      false,
    );
    expect(
      isProviderInstallProgressEvent({
        ...valid,
        manualFallback: { manager: "Nix" },
      }),
    ).toBe(false);

    expect(isTerminalInstallStage("queued")).toBe(false);
    expect(isTerminalInstallStage("running")).toBe(false);
    expect(isTerminalInstallStage("output")).toBe(false);
    expect(isTerminalInstallStage("succeeded")).toBe(true);
    expect(isTerminalInstallStage("failed")).toBe(true);
    expect(isTerminalInstallStage("cancelled")).toBe(true);
  });

  test("routes install plan inspection, progress subscriptions, start, and status through ShellTransport", async () => {
    const progressChannel = createEventChannel<ProviderInstallProgressEvent>();
    let snapshot: InstallerSnapshot = {
      active: null,
      queued: [],
      recent: null,
      logLines: [],
      logTruncated: false,
    };

    installTestTransports({
      shell: {
        inspectProviderInstallPlan: async (params) => ({
          driver: params.driver,
          instanceId: params.instanceId ?? null,
          installed: true,
          binaryPath: "/nix/store/demo/bin/claude",
          resolvedPath: "/nix/store/demo/bin/claude",
          source: "manual_external",
          recommendedAction: "manual_only",
          installChannelLabel: "Official Shell Installer",
          manualGuidance: {
            manager: "Nix",
            command: "nix profile upgrade 'claude'",
            reason: "Read-only Nix store",
          },
        }),
        subscribeProviderInstallProgress: progressChannel.subscribe,
        startProviderInstall: async (params) => {
          snapshot = {
            ...snapshot,
            recent: {
              taskId: "t-42",
              driver: params.driver,
              instanceId: params.instanceId ?? null,
              action: "install",
              stage: "succeeded",
              lastMessage: "Installed successfully",
              startedAtMs: 1_700_000_000_000,
              updatedAtMs: 1_700_000_001_000,
              error: null,
              manualFallback: null,
            },
          };
          return {
            taskId: "t-42",
            driver: params.driver,
            instanceId: params.instanceId ?? null,
            action: "install",
            stage: "queued",
            queuePosition: 0,
          };
        },
        getProviderInstallStatus: async () => snapshot,
      },
    });

    const plan = await inspectProviderInstallPlan({
      driver: "claude",
      instanceId: "claude",
    });
    expect(plan.recommendedAction).toBe("manual_only");
    expect(plan.manualGuidance?.manager).toBe("Nix");

    const received: ProviderInstallProgressEvent[] = [];
    const unlisten = await subscribeProviderInstallProgress((ev) => {
      received.push(ev);
    });

    progressChannel.emit({
      taskId: "t-42",
      driver: "pi",
      instanceId: "pi",
      action: "install",
      stage: "output",
      message: "added 1 package",
      error: null,
      manualFallback: null,
      refreshedStatus: null,
      timestampMs: 1_700_000_000_500,
    });
    expect(received).toHaveLength(1);
    expect(received[0]?.message).toBe("added 1 package");

    const handle = await startProviderInstall({
      driver: "pi",
      instanceId: "pi",
    });
    expect(handle.taskId).toBe("t-42");
    const status = await getProviderInstallStatus();
    expect(status.recent?.driver).toBe("pi");

    unlisten();
    progressChannel.emit({
      taskId: "t-42",
      driver: "pi",
      instanceId: "pi",
      action: "install",
      stage: "succeeded",
      message: "done",
      error: null,
      manualFallback: null,
      refreshedStatus: null,
      timestampMs: 1_700_000_001_000,
    });
    expect(received).toHaveLength(1);
  });
});
