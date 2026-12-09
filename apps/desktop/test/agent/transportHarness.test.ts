/**
 * Unit tests for the scoped per-test transport injection seam (`test/support/transportHarness.ts`).
 * Verifies that the single desktop backend entry routes client/shell/installer/antigravityAuth
 * commands through installed stubs, fails loudly for unmocked methods, propagates structured
 * CommandFailure errors, isolates event channels, and restores nested overrides cleanly.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { DesktopUpdateState } from "@pamu/contracts";
import { startAntigravityLogin } from "@/agent/antigravityAuth";
import { listWorkspaces } from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import { inspectProviderInstallPlan } from "@/agent/installer";
import { getHostInfo, subscribeUpdateState } from "@/agent/shell";
import type { AgentTransport, ShellTransport } from "@/agent/transport";
import {
  createCommandFailure,
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "../support/transportHarness";

afterEach(() => {
  resetTestTransports();
});

describe("scoped test transport injection seam", () => {
  test("routes client, shell, installer, and antigravityAuth facades through installed stubs and restores cleanly", async () => {
    const restore = installTestTransports({
      agent: {
        listWorkspaces: async () => [
          {
            id: "ws-1",
            path: "/repo/pamu",
            name: "pamu",
            available: true,
            isGitRepo: true,
            gitBranch: "main",
            lastOpenedAt: 1_000,
          },
        ],
      },
      shell: {
        getHostInfo: async () => ({
          version: "0.2.0",
          platform: "windows",
          logDir: "C:\\logs",
        }),
        inspectProviderInstallPlan: async ({ driver, instanceId }) => ({
          driver,
          instanceId: instanceId ?? null,
          installed: true,
          binaryPath: "/usr/bin/claude",
          resolvedPath: "/usr/bin/claude",
          source: "cli_self_update",
          recommendedAction: "upgrade",
          installChannelLabel: "Official",
          manualGuidance: null,
        }),
        startAntigravityLogin: async (instanceId) => ({
          instanceId,
          started: true,
        }),
      },
    });

    try {
      expect((await listWorkspaces())[0]?.id).toBe("ws-1");
      expect((await getHostInfo()).version).toBe("0.2.0");
      expect(
        (
          await inspectProviderInstallPlan({
            driver: "claude",
            instanceId: "claude",
          })
        ).recommendedAction,
      ).toBe("upgrade");
      expect(await startAntigravityLogin("antigravity")).toEqual({
        instanceId: "antigravity",
        started: true,
      });
    } finally {
      restore();
    }
  });

  test("fails loudly with the exact transport and method name when an unmocked method is invoked", async () => {
    installTestTransports({
      agent: {},
      shell: {},
    });

    expect(() => listWorkspaces()).toThrow(
      /Unexpected DesktopTransport\.listWorkspaces\(\) call in test/,
    );
    expect(() => getHostInfo()).toThrow(
      /Unexpected DesktopTransport\.getHostInfo\(\) call in test/,
    );
  });

  test("supports nested overrides and restores prior stubs without leaking across scopes", async () => {
    const outerRestore = installTestTransports({
      shell: {
        getHostInfo: async () => ({
          version: "1.0.0",
          platform: "linux",
          logDir: null,
        }),
      },
    });

    const innerRestore = installTestTransports({
      shell: {
        getHostInfo: async () => ({
          version: "2.0.0",
          platform: "macos",
          logDir: null,
        }),
      },
    });

    expect((await getHostInfo()).version).toBe("2.0.0");
    innerRestore();
    expect((await getHostInfo()).version).toBe("1.0.0");
    outerRestore();
  });

  test("propagates typed CommandFailure errors and delivers scripted event channel payloads until unlisten", async () => {
    const updateChannel = createEventChannel<DesktopUpdateState>();
    const agent: Partial<AgentTransport> = {
      listWorkspaces: async () => {
        throw createCommandFailure(
          "storage_quota_exceeded",
          "History storage quota reached",
          "PAMU-TEST-QUOTA",
        );
      },
    };
    const shell: Partial<ShellTransport> = {
      subscribeUpdateState: updateChannel.subscribe,
    };
    installTestTransports({ agent, shell });

    let caught: unknown;
    try {
      await listWorkspaces();
    } catch (error) {
      caught = error;
    }
    expect(hasCommandFailureCode(caught, "storage_quota_exceeded")).toBe(true);

    const seen: string[] = [];
    const unlisten = await subscribeUpdateState((state) => {
      seen.push(state.status);
    });
    expect(updateChannel.listenerCount()).toBe(1);

    const baseState: DesktopUpdateState = {
      status: "checking",
      currentVersion: "0.1.0",
      availableVersion: null,
      downloadedVersion: null,
      releaseNotes: null,
      releaseDate: null,
      downloadUrl: null,
      inAppUpdateSupported: true,
      packagingKind: "nsis",
      checkedAt: null,
      downloadProgress: null,
      message: null,
      errorContext: null,
      errorId: null,
      canRetry: false,
      endpointOverridden: false,
    };
    updateChannel.emit(baseState);
    expect(seen).toEqual(["checking"]);

    unlisten();
    expect(updateChannel.listenerCount()).toBe(0);
    updateChannel.emit({ ...baseState, status: "available" });
    expect(seen).toEqual(["checking"]);
  });
});
