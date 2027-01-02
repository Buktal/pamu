/**
 * Behavior tests for Model Picker Popover, search filtering, vision badges,
 * Default fallback, failure + retry banner, discrete reasoning effort slider & Ctrl+T cycling,
 * per-thread execution settings isolation, and post-submit provider seed inheritance.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import type {
  ModelInfo,
  ProviderCatalogSnapshot,
  Thread,
  ThreadSnapshot,
} from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  createThread,
  fetchThreadSnapshot,
  listProviderCatalog,
  setThreadExecutionSettings,
} from "@/agent/client";
import {
  cycleReasoningEffortOnDemand,
  ModelPickerContent,
  ModelPickerPopover,
} from "@/features/threads/composer-catalog/ModelPickerPopover";
import { ModelPickerInstanceList } from "@/features/threads/composer-catalog/ModelPickerSections";
import {
  filterCatalogModels,
  findSelectedCatalogModel,
  getNextReasoningEffort,
  matchesDefaultModelOption,
  resolveEffectiveReasoningEffort,
} from "@/features/threads/composer-catalog/modelCatalogUtils";
import {
  findHighUsageQuotaWindow,
  QUOTA_HIGH_USAGE_THRESHOLD_PERCENT,
  selectPrimarySwitcherQuotaWindows,
} from "@/features/threads/composer-catalog/quotaSwitcherModel";
import { buildProviderCatalogQueryKey } from "@/features/threads/composer-catalog/useProviderCatalog";
import i18n from "@/i18n";
import { appQueryClient } from "@/lib/queryClient";
import { resolveProviderSeedExecutionSettings } from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

const SAMPLE_MODELS: readonly ModelInfo[] = [
  {
    id: "claude-sonnet-4-6",
    displayName: "Claude Sonnet 4.6",
    description: "Balanced coding model",
    supportsVision: true,
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
    contextWindow: null,
  },
  {
    id: "claude-opus-4-6",
    displayName: "Claude Opus 4.6",
    description: "Deep reasoning flagship",
    supportsVision: true,
    effortLevels: ["low", "medium", "high", "max"],
    defaultEffort: "high",
    contextWindow: null,
  },
  {
    id: "text-only-fast",
    displayName: "Text Fast",
    description: "Quick text model",
    supportsVision: false,
    effortLevels: [],
    defaultEffort: null,
    contextWindow: null,
  },
];

afterEach(() => {
  resetTestTransports();
  appQueryClient.clear();
});

describe("modelCatalogUtils filtering, effort resolution, cycling, and seed inheritance", () => {
  test("filters models across display name, id, and description while matching default fallback", () => {
    expect(filterCatalogModels(SAMPLE_MODELS, "")).toHaveLength(3);
    expect(filterCatalogModels(SAMPLE_MODELS, "opus").map((m) => m.id)).toEqual(
      ["claude-opus-4-6"],
    );
    expect(
      filterCatalogModels(SAMPLE_MODELS, "balanced").map((m) => m.id),
    ).toEqual(["claude-sonnet-4-6"]);
    expect(matchesDefaultModelOption("", "默认（沿用 CLI 配置）")).toBe(true);
    expect(matchesDefaultModelOption("默认", "默认（沿用 CLI 配置）")).toBe(
      true,
    );
    expect(matchesDefaultModelOption("default", "默认（沿用 CLI 配置）")).toBe(
      true,
    );
    expect(matchesDefaultModelOption("opus", "默认（沿用 CLI 配置）")).toBe(
      false,
    );
  });

  test("resolves effective effort and cycles cleanly for Ctrl+T only when 2+ effort levels exist", () => {
    const opus = findSelectedCatalogModel(SAMPLE_MODELS, "claude-opus-4-6");
    expect(resolveEffectiveReasoningEffort(opus, null)).toBe("high");
    expect(getNextReasoningEffort(opus, "high")).toBe("max");
    expect(getNextReasoningEffort(opus, "max")).toBe("low");
    expect(getNextReasoningEffort(opus, "low")).toBe("medium");

    const textOnly = findSelectedCatalogModel(SAMPLE_MODELS, "text-only-fast");
    expect(resolveEffectiveReasoningEffort(textOnly, "high")).toBeNull();
    expect(getNextReasoningEffort(textOnly, "high")).toBeNull();
    expect(getNextReasoningEffort(null, "high")).toBeNull();
  });

  test("resolves per-provider seed execution defaults only after persistence without cross-provider bleed", () => {
    expect(
      resolveProviderSeedExecutionSettings(DEFAULT_DESKTOP_SETTINGS, "claude"),
    ).toEqual({
      permissionMode: "ask",
      modelId: null,
      reasoningEffort: null,
    });

    const saved = applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, {
      providerDefaults: {
        instanceId: "claude",
        lastPermissionMode: "auto_edit",
        lastModelId: "claude-opus-4-6",
        lastReasoningEffort: "max",
      },
    });
    expect(resolveProviderSeedExecutionSettings(saved, "claude")).toEqual({
      permissionMode: "auto_edit",
      modelId: "claude-opus-4-6",
      reasoningEffort: "max",
    });
    expect(resolveProviderSeedExecutionSettings(saved, "codex")).toEqual({
      permissionMode: "ask",
      modelId: null,
      reasoningEffort: null,
    });
  });
});

describe("per-thread model & effort isolation and catalog client transport", () => {
  test("isolates model and reasoning effort updates to the target thread without mutating other threads", async () => {
    const threads = new Map<string, Thread>();
    let seqId = 0;

    installTestTransports({
      agent: {
        createThread: async (input) => {
          seqId += 1;
          const thread: Thread = {
            id: `thread-${seqId}`,
            workspaceId: "ws-1",
            workspace: input.workspace,
            worktreePath: input.worktreePath ?? null,
            worktreeBranch: input.worktreeBranch ?? null,
            executionRootAvailable: true,
            provider: input.provider,
            instanceId: input.provider.instanceId ?? input.provider.provider,
            instanceDisplayName: "Claude Code",
            instanceAccentColor: null,
            instanceDeleted: false,
            title: null,
            isTitleLocked: false,
            nativeSessionId: null,
            forkedFromThreadId: null,
            forkedFromTurnId: null,
            forkedFromTurnOrdinal: null,
            importSourceProviderId: null,
            isImportHistoryTruncated: false,
            importedAt: null,
            contextUsage: null,
            isContextUsagePending: false,
            permissionMode: input.permissionMode ?? "read_only",
            modelId: input.modelId ?? null,
            reasoningEffort: input.reasoningEffort ?? null,
            pinnedAt: null,
            archivedAt: null,
            createdAt: 1_000,
            updatedAt: 1_000,
          };
          threads.set(thread.id, thread);
          return { thread, worktreeBootstrap: null };
        },
        setThreadExecutionSettings: async (patch) => {
          const current = threads.get(patch.threadId);
          if (!current) throw new Error(`missing thread ${patch.threadId}`);
          const next: Thread = {
            ...current,
            modelId:
              patch.modelId !== undefined ? patch.modelId : current.modelId,
            reasoningEffort:
              patch.reasoningEffort !== undefined
                ? patch.reasoningEffort
                : current.reasoningEffort,
          };
          threads.set(next.id, next);
          return next;
        },
        fetchThreadSnapshot: async (threadId): Promise<ThreadSnapshot> => {
          const thread = threads.get(threadId);
          if (!thread) throw new Error(`missing thread ${threadId}`);
          return {
            thread,
            seq: 1,
            turns: [],
            requests: [],
            plan: null,
            capabilities: null,
            notices: [],
            olderCursor: null,
            hasMoreHistory: false,
            totalTurnCount: 0,
            compactionStarting: false,
            queuedFollowups: [],
            followupPauseReason: null,
            pendingImmediateFollowupId: null,
          };
        },
      },
    });

    const provider = {
      provider: "claude",
      executablePath: null,
      serverUrl: null,
    };
    const { thread: threadA } = await createThread({
      workspace: "/repo",
      provider,
      modelId: "claude-sonnet-4-6",
      reasoningEffort: "medium",
    });
    const { thread: threadB } = await createThread({
      workspace: "/repo",
      provider,
      modelId: "claude-sonnet-4-6",
      reasoningEffort: "medium",
    });

    await setThreadExecutionSettings({
      threadId: threadA.id,
      modelId: "claude-opus-4-6",
      reasoningEffort: "max",
    });
    expect((await fetchThreadSnapshot(threadA.id)).thread.modelId).toBe(
      "claude-opus-4-6",
    );
    expect((await fetchThreadSnapshot(threadA.id)).thread.reasoningEffort).toBe(
      "max",
    );
    expect((await fetchThreadSnapshot(threadB.id)).thread.modelId).toBe(
      "claude-sonnet-4-6",
    );
    expect((await fetchThreadSnapshot(threadB.id)).thread.reasoningEffort).toBe(
      "medium",
    );

    // Clearing modelId to null resets strictly threadA to Default (use CLI config).
    await setThreadExecutionSettings({
      threadId: threadA.id,
      modelId: null,
      reasoningEffort: null,
    });
    expect((await fetchThreadSnapshot(threadA.id)).thread.modelId).toBeNull();
    expect(
      (await fetchThreadSnapshot(threadA.id)).thread.reasoningEffort,
    ).toBeNull();
  });

  test("serves provider catalog and supports error/retry refresh responses", async () => {
    let mode: "seeded" | "fetcher" = "seeded";
    let calls = 0;

    installTestTransports({
      agent: {
        listProviderCatalog: async ({ forceRefresh }) => {
          if (mode === "seeded") {
            return {
              models: [...SAMPLE_MODELS],
              slashCommands: [],
              fetchedAt: 123,
              stale: false,
              error: null,
            };
          }
          calls += 1;
          return {
            models: [...SAMPLE_MODELS],
            slashCommands: [],
            fetchedAt: 123,
            stale: !forceRefresh,
            error: forceRefresh ? null : "CLI unavailable",
          };
        },
      },
    });

    const snap = await listProviderCatalog({
      instanceId: "claude",
      workspacePath: "/repo",
    });
    expect(snap.models.map((m) => m.id)).toEqual([
      "claude-sonnet-4-6",
      "claude-opus-4-6",
      "text-only-fast",
    ]);

    mode = "fetcher";
    const errored = await listProviderCatalog({
      instanceId: "claude",
      workspacePath: "/repo",
      forceRefresh: false,
    });
    expect(errored.error).toBe("CLI unavailable");
    const retried = await listProviderCatalog({
      instanceId: "claude",
      workspacePath: "/repo",
      forceRefresh: true,
    });
    expect(retried.error).toBeNull();
    expect(calls).toBe(2);
  });
});

describe("ModelPickerContent & ModelPickerPopover rendering", () => {
  test("renders default fallback, vision badges, search box, error retry banner, and discrete effort slider", () => {
    const snapshot: ProviderCatalogSnapshot = {
      models: [...SAMPLE_MODELS],
      slashCommands: [],
      fetchedAt: 1_000,
      stale: true,
      error: "Failed to refresh CLI catalog",
    };
    const html = renderToStaticMarkup(
      createElement(ModelPickerContent, {
        providerLabel: "Claude Code",
        snapshot,
        isLoading: false,
        isRefreshing: false,
        modelId: "claude-opus-4-6",
        reasoningEffort: "max",
        effortShortcutLabel: "Ctrl+T",
        onSelectModel: () => {},
        onSelectEffort: () => {},
        onRefresh: () => {},
      }),
    );

    expect(html).toContain('data-testid="model-picker-search"');
    expect(html).toContain('data-slot="input-group"');
    expect(html).toContain('data-testid="model-picker-refresh"');
    expect(html).toContain('data-testid="model-picker-error"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="model-picker-retry"');
    expect(html).toContain('data-testid="model-option-default"');
    expect(html).toContain('data-testid="model-option-claude-opus-4-6"');
    expect(html).toContain('data-testid="model-vision-badge"');
    expect(html).toContain('data-testid="reasoning-effort-section"');
    expect(html).toContain('data-testid="reasoning-effort-slider"');
    expect(html).toContain('data-slot="slider"');
    expect(html).toContain("aria-valuetext=");
    // Single-element array value must render exactly one slider thumb (never Base UI's 2-thumb range fallback).
    expect(html.match(/data-slot="slider-thumb"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="reasoning-effort-thumb"');
    expect(html).toContain("top-0.5 size-7");
    expect(html).toContain("rounded-l-full");
    expect(html).toContain('data-max="true"');
    expect(html).toContain("pamu-effort-slider-control");
    expect(html).toContain("Ctrl+T");
  });

  test("omits reasoning effort slider when selected model has no effort levels or Default is selected", () => {
    const snapshot: ProviderCatalogSnapshot = {
      models: [...SAMPLE_MODELS],
      slashCommands: [],
      fetchedAt: 1_000,
      stale: false,
      error: null,
    };
    const defaultHtml = renderToStaticMarkup(
      createElement(ModelPickerContent, {
        providerLabel: "Claude Code",
        snapshot,
        isLoading: false,
        isRefreshing: false,
        modelId: null,
        reasoningEffort: null,
        effortShortcutLabel: "Ctrl+T",
        onSelectModel: () => {},
        onSelectEffort: () => {},
        onRefresh: () => {},
      }),
    );
    expect(defaultHtml).not.toContain('data-testid="reasoning-effort-slider"');
    expect(defaultHtml).toContain('data-testid="model-option-default"');

    const triggerHtml = renderToStaticMarkup(
      createElement(ModelPickerPopover, {
        providerSettings: {
          provider: "claude",
          executablePath: null,
          serverUrl: null,
        },
        providerLabel: "Claude Code",
        workspacePath: "/repo",
        modelId: null,
        reasoningEffort: null,
        onChange: () => {},
      }),
    );
    expect(triggerHtml).toContain('data-testid="model-picker-trigger"');
    expect(triggerHtml).toContain('data-model-id="default"');
  });

  test("catalog query keys isolate distinct instances of the same driver and providerConfig changes", () => {
    const keyWork = buildProviderCatalogQueryKey(
      {
        provider: "claude",
        instanceId: "claude-work",
        executablePath: null,
        serverUrl: null,
        providerConfig: {
          providerKind: "claude",
          binaryPath: null,
          homePath: "/profiles/work",
          customModels: [],
        },
      },
      "/repo",
    );
    const keyPersonal = buildProviderCatalogQueryKey(
      {
        provider: "claude",
        instanceId: "claude-personal",
        executablePath: null,
        serverUrl: null,
        providerConfig: {
          providerKind: "claude",
          binaryPath: null,
          homePath: "/profiles/work",
          customModels: [],
        },
      },
      "/repo",
    );
    const keyWorkChanged = buildProviderCatalogQueryKey(
      {
        provider: "claude",
        instanceId: "claude-work",
        executablePath: null,
        serverUrl: null,
        providerConfig: {
          providerKind: "claude",
          binaryPath: null,
          homePath: "/profiles/work-v2",
          customModels: [],
        },
      },
      "/repo",
    );
    expect(keyWork).not.toEqual(keyPersonal);
    expect(keyWork).not.toEqual(keyWorkChanged);
  });

  test("renders persisted reasoningEffort before catalog loads and lazy-loads once on Mod+T", async () => {
    await i18n.changeLanguage("en-US");
    const unloadedHtml = renderToStaticMarkup(
      createElement(ModelPickerPopover, {
        providerSettings: {
          provider: "claude",
          executablePath: null,
          serverUrl: null,
        },
        providerLabel: "Claude Code",
        workspacePath: "/repo",
        modelId: "claude-opus-4-6",
        reasoningEffort: "high",
        onChange: () => {},
      }),
    );
    expect(unloadedHtml).toContain('data-reasoning-effort="high"');
    expect(unloadedHtml).toContain("High");

    const updates: Array<{
      modelId: string | null;
      reasoningEffort: string | null;
    }> = [];
    let ensureCalls = 0;
    const inFlightRef = { current: false };
    const mountedRef = { current: true };
    const latestState = {
      modelId: "claude-opus-4-6",
      reasoningEffort: "high",
      disabled: false,
      onChange: (next: {
        modelId: string | null;
        reasoningEffort: string | null;
      }) => updates.push(next),
    };

    let resolveCatalog!: (snap: ProviderCatalogSnapshot) => void;
    const ensureLoaded = () => {
      ensureCalls += 1;
      return new Promise<ProviderCatalogSnapshot>((resolve) => {
        resolveCatalog = resolve;
      });
    };

    expect(
      cycleReasoningEffortOnDemand({
        selectedModel: null,
        modelId: latestState.modelId,
        reasoningEffort: latestState.reasoningEffort,
        workspacePath: "/repo",
        disabled: false,
        catalogFetchedAt: null,
        inFlightRef,
        mountedRef,
        getLatestState: () => latestState,
        ensureLoaded,
      }),
    ).toBe(true);
    // Second rapid Mod+T while loading must not fire a duplicate catalog fetch.
    expect(
      cycleReasoningEffortOnDemand({
        selectedModel: null,
        modelId: latestState.modelId,
        reasoningEffort: latestState.reasoningEffort,
        workspacePath: "/repo",
        disabled: false,
        catalogFetchedAt: null,
        inFlightRef,
        mountedRef,
        getLatestState: () => latestState,
        ensureLoaded,
      }),
    ).toBe(false);
    expect(ensureCalls).toBe(1);

    resolveCatalog({
      models: [...SAMPLE_MODELS],
      slashCommands: [],
      fetchedAt: 1_500,
      stale: false,
      error: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(updates).toEqual([
      { modelId: "claude-opus-4-6", reasoningEffort: "max" },
    ]);
    expect(inFlightRef.current).toBe(false);
    await i18n.changeLanguage("zh-CN");
  });

  test("ModelPickerInstanceList deduplicates identical names and moves settings action to footer in floating submenu mode", () => {
    const html = renderToStaticMarkup(
      createElement(ModelPickerInstanceList, {
        compactSubmenu: true,
        onBack: () => {},
        onOpenProviderSettings: () => {},
        switcher: {
          currentInstanceId: "claude",
          onSelectInstance: () => {},
          options: [
            {
              instanceId: "claude",
              displayName: "Claude Code",
              provider: "claude",
            },
            {
              instanceId: "claude-work",
              displayName: "Work Claude",
              provider: "claude",
            },
          ],
        },
      }),
    );
    expect(html.match(/Claude Code/g)).toHaveLength(2);
    expect(html).toContain("Work Claude");
    expect(html).not.toContain('data-testid="model-picker-instance-back"');
    expect(html).toContain(
      'data-testid="model-picker-submenu-manage-providers"',
    );
    expect(html.indexOf("provider-switch-option-claude-work")).toBeLessThan(
      html.indexOf("model-picker-submenu-manage-providers"),
    );
  });

  test("ModelPickerContent renders aligned AgentAvatar in header and keeps instance switcher inline", () => {
    const html = renderToStaticMarkup(
      createElement(ModelPickerContent, {
        providerLabel: "Work Claude",
        providerKind: "claude",
        providerAccentColor: "emerald",
        snapshot: {
          models: [...SAMPLE_MODELS],
          slashCommands: [],
          fetchedAt: 1_500,
          stale: false,
          error: null,
        },
        isLoading: false,
        isRefreshing: false,
        modelId: "claude-opus-4-6",
        reasoningEffort: "high",
        effortShortcutLabel: "Ctrl+T",
        onSelectModel: () => {},
        onSelectEffort: () => {},
        onRefresh: () => {},
        providerSwitcher: {
          currentInstanceId: "claude-work",
          onSelectInstance: () => {},
          options: [
            {
              instanceId: "claude-work",
              displayName: "Work Claude",
              provider: "claude",
              providerKind: "claude",
              accentColor: "emerald",
            },
          ],
        },
      }),
    );
    expect(html).toContain("data-agent-avatar");
    expect(html).toContain("Work Claude");
  });

  test("quotaSwitcherModel selects primary windows and enforces exact >= 90% high-usage threshold", () => {
    expect(QUOTA_HIGH_USAGE_THRESHOLD_PERCENT).toBe(90);
    expect(selectPrimarySwitcherQuotaWindows([])).toEqual([]);
    expect(findHighUsageQuotaWindow([])).toBeNull();

    const selected = selectPrimarySwitcherQuotaWindows([
      {
        windowId: "seven_day_sonnet",
        label: "7d Sonnet",
        usedPercent: 95,
        resetAtMs: 2_000_000,
      },
      {
        windowId: "five_hour",
        label: "5h",
        usedPercent: 38,
        resetAtMs: 1_500_000,
      },
      {
        windowId: "seven_day",
        label: "7d",
        usedPercent: 72,
        resetAtMs: 2_500_000,
      },
    ]);
    expect(selected.map((slot) => slot.windowId)).toEqual([
      "five_hour",
      "seven_day",
    ]);

    // Below 90% primary threshold -> no high-usage hint even if a non-primary sub-window is >= 90%.
    expect(
      findHighUsageQuotaWindow([
        {
          windowId: "five_hour",
          label: "5h",
          usedPercent: 89.4,
          resetAtMs: 1_500_000,
        },
        {
          windowId: "seven_day_sonnet",
          label: "7d Sonnet",
          usedPercent: 96,
          resetAtMs: 2_500_000,
        },
      ]),
    ).toBeNull();

    // At exactly 90% on a primary window -> triggers high-usage hint.
    const high = findHighUsageQuotaWindow([
      {
        windowId: "primary",
        label: "5h",
        usedPercent: 90,
        resetAtMs: 1_500_000,
      },
      {
        windowId: "secondary",
        label: "7d",
        usedPercent: 45,
        resetAtMs: 2_500_000,
      },
    ]);
    expect(high).toEqual({
      window: {
        windowId: "primary",
        label: "5h",
        usedPercent: 90,
        resetAtMs: 1_500_000,
      },
      usedPercent: 90,
      remainingPercent: 10,
    });
  });

  test("ModelPickerInstanceList & ModelPickerContent show compact cached quota only when present and non-blocking >=90% switch hint", async () => {
    const fixedNowMs = 1_760_000_000_000;
    const resetIn2h15m = fixedNowMs + (2 * 60 + 15) * 60 * 1_000;

    await i18n.changeLanguage("zh-CN");
    const healthyListHtml = renderToStaticMarkup(
      createElement(ModelPickerInstanceList, {
        nowMs: fixedNowMs,
        onBack: () => {},
        switcher: {
          currentInstanceId: "codex-a",
          onSelectInstance: () => {},
          options: [
            {
              instanceId: "codex-a",
              displayName: "Codex A",
              provider: "codex",
              quotaWindows: [
                {
                  windowId: "primary",
                  label: "5h",
                  usedPercent: 38,
                  resetAtMs: resetIn2h15m,
                },
              ],
            },
            {
              instanceId: "claude-empty",
              displayName: "Claude Plain",
              provider: "claude",
            },
          ],
        },
      }),
    );
    // Cached quota renders compact remaining % + hairline bar + reset countdown ONLY for codex-a.
    expect(
      healthyListHtml.match(/data-testid="provider-switch-quota"/g),
    ).toHaveLength(1);
    expect(healthyListHtml).toContain("5h");
    expect(healthyListHtml).toContain("剩 62%");
    expect(healthyListHtml).toContain("2h 15m");
    expect(healthyListHtml).toContain('data-slot="progress"');
    // Healthy <90% instance must emit zero warning hint noise.
    expect(healthyListHtml).not.toContain(
      'data-testid="model-picker-high-quota-hint"',
    );

    // >=90% active instance surfaces a subtle non-blocking hint in both models view and trigger.
    const highQuotaSwitcher = {
      currentInstanceId: "codex-hot",
      onSelectInstance: () => {},
      options: [
        {
          instanceId: "codex-hot",
          displayName: "Codex Hot",
          provider: "codex",
          quotaWindows: [
            {
              windowId: "primary",
              label: "5h",
              usedPercent: 92,
              resetAtMs: resetIn2h15m,
            },
          ],
        },
        {
          instanceId: "codex-backup",
          displayName: "Codex Backup",
          provider: "codex",
          quotaWindows: [
            {
              windowId: "primary",
              label: "5h",
              usedPercent: 15,
              resetAtMs: resetIn2h15m,
            },
          ],
        },
      ],
    };

    const zhHighHtml = renderToStaticMarkup(
      createElement(ModelPickerContent, {
        providerLabel: "Codex Hot",
        nowMs: fixedNowMs,
        snapshot: {
          models: [...SAMPLE_MODELS],
          slashCommands: [],
          fetchedAt: 1_500,
          stale: false,
          error: null,
        },
        isLoading: false,
        isRefreshing: false,
        modelId: null,
        reasoningEffort: null,
        effortShortcutLabel: "Ctrl+T",
        onSelectModel: () => {},
        onSelectEffort: () => {},
        onRefresh: () => {},
        providerSwitcher: highQuotaSwitcher,
      }),
    );
    expect(zhHighHtml).toContain('data-testid="model-picker-high-quota-hint"');
    expect(zhHighHtml).toContain("92%");
    expect(zhHighHtml).toContain("账号");
    // Interactive switch hint button must not carry role="status".
    const interactiveHintTag = zhHighHtml.match(
      /<button[^>]*data-testid="model-picker-high-quota-hint"[^>]*>/,
    )?.[0];
    expect(interactiveHintTag).toBeDefined();
    expect(interactiveHintTag).not.toContain('role="status"');

    await i18n.changeLanguage("en-US");
    const enHighListHtml = renderToStaticMarkup(
      createElement(ModelPickerInstanceList, {
        nowMs: fixedNowMs,
        onBack: () => {},
        switcher: highQuotaSwitcher,
      }),
    );
    expect(enHighListHtml).toContain(
      'data-testid="model-picker-high-quota-hint"',
    );
    const staticHintTag = enHighListHtml.match(
      /<div[^>]*data-testid="model-picker-high-quota-hint"[^>]*>/,
    )?.[0];
    expect(staticHintTag).toContain('role="status"');
    expect(enHighListHtml).toContain("8% left");
    expect(enHighListHtml).toContain("85% left");
    expect(enHighListHtml).toContain("92%");

    // Floating hover submenu passes hideHighQuotaHint so parent ModelPickerContent does not duplicate the warning.
    const hoverSubmenuHtml = renderToStaticMarkup(
      createElement(ModelPickerInstanceList, {
        compactSubmenu: true,
        hideHighQuotaHint: true,
        nowMs: fixedNowMs,
        onBack: () => {},
        switcher: highQuotaSwitcher,
      }),
    );
    expect(hoverSubmenuHtml).not.toContain(
      'data-testid="model-picker-high-quota-hint"',
    );

    // Single-view modelCatalogDisabled popover uses compactSubmenu without hideHighQuotaHint and keeps the >=90% warning visible.
    const catalogDisabledHtml = renderToStaticMarkup(
      createElement(ModelPickerContent, {
        providerLabel: "Codex Hot",
        nowMs: fixedNowMs,
        snapshot: {
          models: [],
          slashCommands: [],
          fetchedAt: 1_500,
          stale: false,
          error: null,
        },
        isLoading: false,
        isRefreshing: false,
        modelId: null,
        reasoningEffort: null,
        effortShortcutLabel: "Ctrl+T",
        onSelectModel: () => {},
        onSelectEffort: () => {},
        onRefresh: () => {},
        modelCatalogDisabled: true,
        providerSwitcher: highQuotaSwitcher,
      }),
    );
    expect(catalogDisabledHtml).toContain(
      'data-testid="model-picker-instance-list"',
    );
    expect(catalogDisabledHtml).toContain(
      'data-testid="model-picker-high-quota-hint"',
    );
    expect(catalogDisabledHtml).toContain("92%");

    const highTriggerHtml = renderToStaticMarkup(
      createElement(ModelPickerPopover, {
        providerSettings: {
          provider: "codex",
          instanceId: "codex-hot",
          executablePath: null,
          serverUrl: null,
        },
        providerLabel: "Codex Hot",
        workspacePath: "/repo",
        modelId: null,
        reasoningEffort: null,
        onChange: () => {},
        providerSwitcher: highQuotaSwitcher,
      }),
    );
    expect(highTriggerHtml).toContain(
      'data-testid="model-picker-high-quota-dot"',
    );

    const healthyTriggerHtml = renderToStaticMarkup(
      createElement(ModelPickerPopover, {
        providerSettings: {
          provider: "codex",
          instanceId: "codex-backup",
          executablePath: null,
          serverUrl: null,
        },
        providerLabel: "Codex Backup",
        workspacePath: "/repo",
        modelId: null,
        reasoningEffort: null,
        onChange: () => {},
        providerSwitcher: {
          ...highQuotaSwitcher,
          currentInstanceId: "codex-backup",
        },
      }),
    );
    expect(healthyTriggerHtml).not.toContain(
      'data-testid="model-picker-high-quota-dot"',
    );

    await i18n.changeLanguage("zh-CN");
  });
});
