/**
 * Unit and integration tests for startup concurrent model catalog prefetching:
 * - Bounded-concurrency background prefetching for eligible configured instances
 * - Skipping disabled, checking, missing-CLI, unauthenticated, and non-catalog instances
 * - In-flight deduplication and React Query cache synchronization
 * - Silent failure degradation without toasts or cache error poisoning
 * - Official Login vs API Key environmentFingerprint isolation
 *   and stale default model reconciliation in workspace execution presets
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  ModelInfo,
  ProviderCapabilities,
  ProviderCatalogSnapshot,
  ProviderInstanceConfig,
  Workspace,
} from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { LRUCache } from "lru-cache";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { DEFAULT_PROVIDER_CAPABILITIES } from "@/features/providers/status/providerCapabilitiesModel";
import type { ProviderReadiness } from "@/features/providers/status/providerReadiness";
import {
  isInstanceEligibleForStartupCatalogPrefetch,
  prefetchEligibleProviderCatalogs,
  type StartupPrefetchCandidate,
} from "@/features/providers/status/useStartupModelCatalogPrefetch";
import {
  buildProviderCatalogKeyForInstance,
  prefetchProviderCatalog,
  readCachedProviderModels,
  refreshProviderCatalogForInstance,
  resolveWorkspaceExecutionPreset,
} from "@/state";
import { DEFAULT_DESKTOP_SETTINGS } from "@/state/settings/desktopSettingsModel";

function makeModel(id: string, displayName: string): ModelInfo {
  return {
    id,
    displayName,
    description: null,
    supportsVision: true,
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
    contextWindow: 200_000,
  };
}

function makeInstance(
  id: string,
  overrides: Partial<ProviderInstanceConfig> = {},
): ProviderInstanceConfig {
  return {
    id,
    providerKind: "claude",
    displayName: id,
    accentColor: "amber",
    enabled: true,
    builtinDefault: id === "claude",
    favoriteModels: [],
    hiddenModels: [],
    costMultiplierBps: null,
    lastPermissionMode: null,
    lastModelId: null,
    lastReasoningEffort: null,
    environment: [],
    config: {
      providerKind: "claude",
      binaryPath: null,
      homePath: null,
      customModels: [],
    },
    ...overrides,
  };
}

function makeReadiness(
  kind: ProviderReadiness["kind"],
  overrides: Partial<ProviderReadiness> = {},
): ProviderReadiness {
  const cliAvailable =
    kind === "ready" || kind === "auth-unknown" || kind === "unauthenticated";
  return {
    kind,
    cliAvailable,
    canEnterWorkbench: kind === "ready" || kind === "auth-unknown",
    version: cliAvailable ? "2.0.0" : null,
    executablePath: cliAvailable ? "/usr/local/bin/claude" : null,
    auth: null,
    errorReason: null,
    diagnostics: [],
    negotiatedCapabilities: null,
    authMethods: [],
    ...overrides,
  };
}

function makeCandidate(
  id: string,
  options: {
    instance?: Partial<ProviderInstanceConfig>;
    readinessKind?: ProviderReadiness["kind"];
    modelCatalog?: boolean;
  } = {},
): StartupPrefetchCandidate {
  const capabilities: ProviderCapabilities = {
    ...DEFAULT_PROVIDER_CAPABILITIES.claude,
    modelCatalog: options.modelCatalog ?? true,
  };
  return {
    instance: makeInstance(id, options.instance),
    readiness: makeReadiness(options.readinessKind ?? "ready"),
    capabilities,
  };
}

afterEach(() => {
  resetTestTransports();
});

describe("Startup model catalog prefetch eligibility", () => {
  test("selects only enabled, installed, workbench-usable instances supporting modelCatalog", () => {
    expect(
      isInstanceEligibleForStartupCatalogPrefetch(
        makeCandidate("ready-inst", { readinessKind: "ready" }),
      ),
    ).toBe(true);
    expect(
      isInstanceEligibleForStartupCatalogPrefetch(
        makeCandidate("auth-unknown-inst", { readinessKind: "auth-unknown" }),
      ),
    ).toBe(true);

    expect(
      isInstanceEligibleForStartupCatalogPrefetch(
        makeCandidate("disabled-inst", { instance: { enabled: false } }),
      ),
    ).toBe(false);
    expect(
      isInstanceEligibleForStartupCatalogPrefetch(
        makeCandidate("checking-inst", { readinessKind: "checking" }),
      ),
    ).toBe(false);
    expect(
      isInstanceEligibleForStartupCatalogPrefetch(
        makeCandidate("missing-inst", { readinessKind: "cli-missing" }),
      ),
    ).toBe(false);
    expect(
      isInstanceEligibleForStartupCatalogPrefetch(
        makeCandidate("unauth-inst", { readinessKind: "unauthenticated" }),
      ),
    ).toBe(false);
    expect(
      isInstanceEligibleForStartupCatalogPrefetch(
        makeCandidate("no-catalog-inst", { modelCatalog: false }),
      ),
    ).toBe(false);
  });
});

describe("Startup concurrent prefetching, deduplication, and silent degradation", () => {
  test("prefetches eligible instances concurrently within bounded concurrency and skips ineligible ones", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let activeRequests = 0;
    let maxObservedConcurrency = 0;
    const requestedIds: string[] = [];

    installTestTransports({
      agent: {
        listProviderCatalog: async ({ instanceId, forceRefresh }) => {
          expect(forceRefresh).toBe(false);
          requestedIds.push(instanceId);
          activeRequests += 1;
          maxObservedConcurrency = Math.max(
            maxObservedConcurrency,
            activeRequests,
          );
          await new Promise((resolve) => setTimeout(resolve, 15));
          activeRequests -= 1;
          return {
            models: [makeModel(`${instanceId}-sonnet`, `${instanceId} Sonnet`)],
            slashCommands: [],
            fetchedAt: Date.now(),
            stale: false,
            error: null,
          };
        },
      },
    });

    const candidates = [
      makeCandidate("inst-1"),
      makeCandidate("inst-2"),
      makeCandidate("inst-3"),
      makeCandidate("inst-4"),
      makeCandidate("inst-5"),
      makeCandidate("inst-disabled", { instance: { enabled: false } }),
      makeCandidate("inst-unauth", { readinessKind: "unauthenticated" }),
      makeCandidate("inst-missing", { readinessKind: "cli-missing" }),
    ];

    const attemptedKeys = new LRUCache<string, true>({ max: 64 });
    const started = await prefetchEligibleProviderCatalogs({
      queryClient,
      instances: candidates,
      workspacePath: "/repo/app",
      maxConcurrency: 2,
      attemptedKeys,
    });

    expect(started).toBe(5);
    expect(requestedIds.sort()).toEqual([
      "inst-1",
      "inst-2",
      "inst-3",
      "inst-4",
      "inst-5",
    ]);
    expect(maxObservedConcurrency).toBe(2);

    // Every prefetched instance is immediately available in the shared React Query cache.
    for (const id of ["inst-1", "inst-2", "inst-3", "inst-4", "inst-5"]) {
      const models = readCachedProviderModels(
        queryClient,
        makeInstance(id),
        "/repo/app",
      );
      expect(models?.map((m) => m.id)).toEqual([`${id}-sonnet`]);
    }

    // Re-running with the same attemptedKeys cache does not re-probe.
    const secondRun = await prefetchEligibleProviderCatalogs({
      queryClient,
      instances: candidates,
      workspacePath: "/repo/app",
      maxConcurrency: 2,
      attemptedKeys,
    });
    expect(secondRun).toBe(0);
    expect(requestedIds).toHaveLength(5);
  });

  test("deduplicates concurrent in-flight prefetches and avoids re-probing fresh cache entries", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let callCount = 0;
    let releaseFirst = () => {};

    installTestTransports({
      agent: {
        listProviderCatalog: async () => {
          callCount += 1;
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return {
            models: [makeModel("claude-sonnet-4-6", "Claude Sonnet 4.6")],
            slashCommands: [],
            fetchedAt: Date.now(),
            stale: false,
            error: null,
          };
        },
      },
    });

    const instance = makeInstance("claude");
    const first = prefetchProviderCatalog(queryClient, {
      instance,
      workspacePath: "/repo/app",
    });
    const duplicate = prefetchProviderCatalog(queryClient, {
      instance,
      workspacePath: "/repo/app",
    });

    // Wait a tick for the first queryFn to start, then release it.
    await new Promise((resolve) => setTimeout(resolve, 5));
    releaseFirst();
    await Promise.all([first, duplicate]);

    expect(callCount).toBe(1);

    // Subsequent prefetch while still fresh hits React Query cache without calling IPC again.
    const cached = await prefetchProviderCatalog(queryClient, {
      instance,
      workspacePath: "/repo/app",
    });
    expect(callCount).toBe(1);
    expect(cached?.models.map((m) => m.id)).toEqual(["claude-sonnet-4-6"]);
  });

  test("degrades silently on transport rejection and error-only empty snapshots without poisoning cache", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    installTestTransports({
      agent: {
        listProviderCatalog: async ({ instanceId }) => {
          if (instanceId === "throws-inst") {
            throw new Error("Network offline");
          }
          if (instanceId === "error-snap-inst") {
            return {
              models: [],
              slashCommands: [],
              fetchedAt: null,
              stale: true,
              error: "API authentication failed (HTTP 401)",
            };
          }
          return {
            models: [makeModel("gpt-5", "GPT-5")],
            slashCommands: [],
            fetchedAt: Date.now(),
            stale: false,
            error: null,
          };
        },
      },
    });

    const candidates = [
      makeCandidate("throws-inst"),
      makeCandidate("error-snap-inst"),
      makeCandidate("healthy-inst"),
    ];

    const started = await prefetchEligibleProviderCatalogs({
      queryClient,
      instances: candidates,
      workspacePath: "/repo/app",
    });
    expect(started).toBe(3);

    // Failed startup prefetches must not poison the React Query cache with error snapshots.
    expect(
      queryClient.getQueryData<ProviderCatalogSnapshot>(
        buildProviderCatalogKeyForInstance(
          makeInstance("throws-inst"),
          "/repo/app",
        ),
      ),
    ).toBeUndefined();
    expect(
      queryClient.getQueryData<ProviderCatalogSnapshot>(
        buildProviderCatalogKeyForInstance(
          makeInstance("error-snap-inst"),
          "/repo/app",
        ),
      ),
    ).toBeUndefined();

    // Healthy instance still succeeds concurrently alongside failures.
    expect(
      readCachedProviderModels(
        queryClient,
        makeInstance("healthy-inst"),
        "/repo/app",
      )?.map((m) => m.id),
    ).toEqual(["gpt-5"]);
  });

  test("does not mark unstarted queued entries as attempted when aborted mid-flight", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const controller = new AbortController();
    const requestedIds: string[] = [];
    let releaseFirst = () => {};

    installTestTransports({
      agent: {
        listProviderCatalog: async ({ instanceId }) => {
          requestedIds.push(instanceId);
          if (instanceId === "inst-a") {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
          return {
            models: [makeModel(`${instanceId}-model`, instanceId)],
            slashCommands: [],
            fetchedAt: Date.now(),
            stale: false,
            error: null,
          };
        },
      },
    });

    const candidates = [makeCandidate("inst-a"), makeCandidate("inst-b")];
    const attemptedKeys = new LRUCache<string, true>({ max: 64 });
    const firstRun = prefetchEligibleProviderCatalogs({
      queryClient,
      instances: candidates,
      workspacePath: "/repo/abort",
      maxConcurrency: 1,
      attemptedKeys,
      signal: controller.signal,
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    releaseFirst();
    const startedFirst = await firstRun;
    expect(startedFirst).toBe(1);
    expect(requestedIds).toEqual(["inst-a"]);

    const startedSecond = await prefetchEligibleProviderCatalogs({
      queryClient,
      instances: candidates,
      workspacePath: "/repo/abort",
      maxConcurrency: 1,
      attemptedKeys,
    });
    expect(startedSecond).toBe(1);
    expect(requestedIds).toEqual(["inst-a", "inst-b"]);
  });
});

describe("API Key vs Official Login isolation and preset reconciliation", () => {
  test("isolates prefetched catalogs by environmentFingerprint and drops stale fallback default models", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const officialInstance = makeInstance("claude", { environment: [] });
    const apiKeyInstance = makeInstance("claude", {
      environment: [
        {
          name: "ANTHROPIC_API_KEY",
          sensitive: true,
          value: null,
          secretRef: "env:claude:ANTHROPIC_API_KEY",
        },
        {
          name: "ANTHROPIC_BASE_URL",
          sensitive: false,
          value: "https://proxy.example.com",
          secretRef: null,
        },
      ],
    });

    // Seed Official Login cache with an official model list containing `haiku`.
    queryClient.setQueryData<ProviderCatalogSnapshot>(
      buildProviderCatalogKeyForInstance(officialInstance, "/repo/app"),
      {
        models: [
          makeModel("claude-haiku-4-5", "Claude Haiku 4.5"),
          makeModel("claude-sonnet-4-6", "Claude Sonnet 4.6"),
        ],
        slashCommands: [],
        fetchedAt: Date.now(),
        stale: false,
        error: null,
      },
    );

    // Before API Key catalog is prefetched, API Key instance must NEVER inherit Official Login models.
    expect(
      readCachedProviderModels(queryClient, apiKeyInstance, "/repo/app"),
    ).toBeUndefined();

    // Startup prefetch for API Key instance returns only the proxy's real models.
    installTestTransports({
      agent: {
        listProviderCatalog: async () => ({
          models: [makeModel("proxy-claude-opus", "Proxy Claude Opus")],
          slashCommands: [],
          fetchedAt: Date.now(),
          stale: false,
          error: null,
        }),
      },
    });

    await prefetchProviderCatalog(queryClient, {
      instance: apiKeyInstance,
      workspacePath: "/repo/app",
    });

    const apiModels = readCachedProviderModels(
      queryClient,
      apiKeyInstance,
      "/repo/app",
    );
    expect(apiModels?.map((m) => m.id)).toEqual(["proxy-claude-opus"]);

    // Official Login cache remains untouched and isolated.
    const officialModels = readCachedProviderModels(
      queryClient,
      officialInstance,
      "/repo/app",
    );
    expect(officialModels?.map((m) => m.id)).toEqual([
      "claude-haiku-4-5",
      "claude-sonnet-4-6",
    ]);

    // New Conversation preset resolution drops stale `claude-haiku-4-5` once real API Key models are cached.
    const workspace: Workspace = {
      id: "ws-1",
      name: "app",
      path: "/repo/app",
      available: true,
      isGitRepo: true,
      gitBranch: "main",
      autoRunWorktreeSetup: false,
      defaultInstanceId: "claude",
      defaultModelId: "claude-haiku-4-5",
      defaultPermissionMode: "ask",
      lastOpenedAt: 1_000,
    };
    const preset = resolveWorkspaceExecutionPreset({
      workspace,
      fallbackInstanceId: "claude",
      enabledInstanceIds: new Set(["claude"]),
      settings: {
        ...DEFAULT_DESKTOP_SETTINGS,
        providerInstances: {
          claude: { ...apiKeyInstance, lastModelId: "claude-haiku-4-5" },
        },
      },
      availableModels: apiModels,
    });
    expect(preset.modelId).toBeNull();
    expect(preset.reasoningEffort).toBeNull();
  });

  test("round10: overlapping refreshProviderCatalogForInstance calls coalesce cleanly without CancelledError", async () => {
    const queryClientA = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const queryClientB = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const instance = makeInstance("claude");
    let resolveFetch!: (snapshot: ProviderCatalogSnapshot) => void;
    let markStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let calls = 0;

    installTestTransports({
      agent: {
        listProviderCatalog: async () => {
          calls += 1;
          markStarted();
          return new Promise<ProviderCatalogSnapshot>((resolve) => {
            resolveFetch = resolve;
          });
        },
      },
    });

    const p1 = refreshProviderCatalogForInstance(queryClientA, {
      instance,
      workspacePath: "/repo/app",
    });
    const p2 = refreshProviderCatalogForInstance(queryClientA, {
      instance,
      workspacePath: "/repo/app",
    });

    await fetchStarted;
    expect(calls).toBe(1);

    // Separate QueryClient instance stays isolated and has no cached snapshot leaked.
    expect(
      readCachedProviderModels(queryClientB, instance, "/repo/app"),
    ).toBeUndefined();

    resolveFetch({
      models: [makeModel("claude-sonnet-4-6", "Claude Sonnet 4.6")],
      slashCommands: [],
      fetchedAt: 1_000,
      stale: false,
      error: null,
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.models.map((m) => m.id)).toEqual(["claude-sonnet-4-6"]);
    expect(r2.models.map((m) => m.id)).toEqual(["claude-sonnet-4-6"]);
  });
});
