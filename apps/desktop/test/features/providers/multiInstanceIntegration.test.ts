/**
 * Integration tests for provider onboarding and home switcher multi-instance behavior:
 * - OnboardingView surfaces all 5 built-in providers (no hardcoded 3-provider array) with one-click install.
 * - Unified model picker provider switcher dynamically reflects enabled instances, single-default vs multi-instance displayName + accent color dot.
 * - New threads bind strictly to the selected `instanceId`, and `useProviderCatalog` isolates caches by `instanceId`.
 * - ComposerToolbar honors live/instance capabilities; ThreadComposerArea renders deleted-instance read-only notice.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import type {
  CreateThreadInput,
  ProviderInstanceConfig,
  Thread,
} from "@pamu/contracts";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import { createThread } from "@/agent/client";
import { OnboardingView } from "@/features/providers/OnboardingView";
import {
  buildInstanceProviderSettings,
  createDefaultProviderConfig,
  resolveInstanceSwitcherLabel,
} from "@/features/providers/providerDescriptorUi";
import { DEFAULT_PROVIDER_CAPABILITIES } from "@/features/providers/status/providerCapabilitiesModel";
import { ComposerToolbar } from "@/features/threads/composer/ComposerToolbar";
import { ModelPickerContent } from "@/features/threads/composer-catalog/ModelPickerPopover";
import { buildProviderCatalogQueryKey } from "@/features/threads/composer-catalog/useProviderCatalog";
import { deriveThreadActivity } from "@/features/threads/submission/threadActivityModel";
import { ThreadComposerArea } from "@/features/threads/ThreadComposerArea";
import { createDefaultBuiltinInstances } from "@/state/settings/desktopSettingsModel";

afterEach(() => {
  resetAppStateForTests();
});

describe("Onboarding, Home Switcher, Thread instanceId Binding & Composer Capability Enforcement", () => {
  test("OnboardingView displays all 5 built-in first-class providers instead of a hardcoded 3-provider list", () => {
    resetAppStateForTests();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(OnboardingView),
      ),
    );
    expect(html).toContain("onboarding-provider-card-claude");
    expect(html).toContain("onboarding-provider-card-codex");
    expect(html).toContain("onboarding-provider-card-antigravity");
    expect(html).toContain("onboarding-provider-card-opencode");
    expect(html).toContain("onboarding-provider-card-pi");
    expect(html).toContain("onboarding-open-settings-button");
    expect(html).toContain("onboarding-enter-workbench");
  });

  test("unified model picker provider switcher reflects enabled instances, single default name, and custom displayName + semantic accent dot", () => {
    const defaults = Object.values(createDefaultBuiltinInstances());
    const claudeDefault = defaults.find((i) => i.id === "claude");
    if (!claudeDefault) throw new Error("expected default claude instance");
    const singleDisplay = resolveInstanceSwitcherLabel(
      claudeDefault,
      defaults,
      "Claude Code",
    );
    const emptySnapshot = {
      models: [],
      slashCommands: [],
      fetchedAt: null,
      error: null,
      stale: false,
    };

    const singleHtml = renderToStaticMarkup(
      createElement(ModelPickerContent, {
        providerLabel: singleDisplay.label,
        snapshot: emptySnapshot,
        isLoading: false,
        isRefreshing: false,
        modelId: null,
        reasoningEffort: null,
        effortShortcutLabel: "Ctrl+T",
        onSelectModel: () => {},
        onSelectEffort: () => {},
        onRefresh: () => {},
        initialView: "instances",
        providerSwitcher: {
          currentInstanceId: claudeDefault.id,
          options: defaults.map((inst) => ({
            instanceId: inst.id,
            displayName: resolveInstanceSwitcherLabel(
              inst,
              defaults,
              inst.displayName,
            ).label,
            provider: inst.providerKind,
          })),
          onSelectInstance: () => {},
        },
      }),
    );
    expect(singleHtml).toContain("Claude Code");
    expect(singleHtml).toContain('data-testid="provider-switch-option-claude"');

    // Add a second Claude instance with custom displayName + violet accent color
    const claudeWork: ProviderInstanceConfig = {
      id: "claude-work",
      providerKind: "claude",
      displayName: "Claude Work",
      accentColor: "violet",
      enabled: true,
      builtinDefault: false,
      environment: [],
      config: createDefaultProviderConfig("claude"),
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
      hiddenModels: [],
      favoriteModels: [],
      costMultiplierBps: null,
    };
    const multiPool = [...defaults, claudeWork];
    const workDisplay = resolveInstanceSwitcherLabel(
      claudeWork,
      multiPool,
      "Claude Code",
    );
    expect(workDisplay.label).toBe("Claude Work");
    expect(workDisplay.showAccentDot).toBe(true);

    const multiHtml = renderToStaticMarkup(
      createElement(ModelPickerContent, {
        providerLabel: workDisplay.label,
        providerAccentColor: "violet",
        providerKind: "claude",
        providerDotClass: "bg-provider-accent-violet",
        snapshot: emptySnapshot,
        isLoading: false,
        isRefreshing: false,
        modelId: null,
        reasoningEffort: null,
        effortShortcutLabel: "Ctrl+T",
        onSelectModel: () => {},
        onSelectEffort: () => {},
        onRefresh: () => {},
        providerSwitcher: {
          currentInstanceId: claudeWork.id,
          options: multiPool.map((inst) => ({
            instanceId: inst.id,
            displayName: resolveInstanceSwitcherLabel(
              inst,
              multiPool,
              inst.displayName,
            ).label,
            provider: inst.providerKind,
            providerKind: inst.providerKind,
            accentColor:
              inst.id === "claude-work" ? ("violet" as const) : undefined,
            dotClass:
              inst.id === "claude-work"
                ? "bg-provider-accent-violet"
                : undefined,
          })),
          onSelectInstance: () => {},
        },
      }),
    );
    expect(multiHtml).toContain("Claude Work");
    expect(multiHtml).toContain("data-agent-avatar");
    expect(multiHtml).toContain("var(--agent-avatar-violet)");
  });

  test("binds newly created threads to the selected multi-account instanceId and isolates catalog query keys by instanceId", async () => {
    resetAppStateForTests();
    const workClaude: ProviderInstanceConfig = {
      id: "claude-work",
      providerKind: "claude",
      displayName: "Claude Work",
      accentColor: "blue",
      enabled: true,
      builtinDefault: false,
      environment: [],
      config: {
        providerKind: "claude",
        binaryPath: null,
        homePath: "/home/dev/.claude-work",
        customModels: [],
      },
      lastPermissionMode: "auto_edit",
      lastModelId: "claude-sonnet-4-5",
      lastReasoningEffort: "high",
      hiddenModels: [],
      favoriteModels: [],
      costMultiplierBps: null,
    };
    const personalClaude = createDefaultBuiltinInstances().claude;
    if (!personalClaude) throw new Error("expected default claude instance");

    const workSettings = buildInstanceProviderSettings(workClaude);
    const personalSettings = buildInstanceProviderSettings(personalClaude);

    // Distinct catalog cache keys prevent two instances of the same driver from sharing cached catalogs
    const workKey = buildProviderCatalogQueryKey(workSettings, "/repo/app");
    const personalKey = buildProviderCatalogQueryKey(
      personalSettings,
      "/repo/app",
    );
    expect(workKey).not.toEqual(personalKey);

    const capturedCreateInputs: CreateThreadInput[] = [];
    installTestTransports({
      agent: {
        createThread: async (input) => {
          capturedCreateInputs.push(input);
          return {
            thread: {
              id: "thread-work-1",
              workspaceId: "ws-app",
              workspace: input.workspace,
              worktreePath: input.worktreePath ?? null,
              worktreeBranch: input.worktreeBranch ?? null,
              executionRootAvailable: true,
              provider: input.provider,
              instanceId: input.instanceId ?? input.provider.provider,
              instanceDisplayName: workClaude.displayName,
              instanceAccentColor: workClaude.accentColor,
              instanceDeleted: false,
              title: "New thread",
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
            },
            worktreeBootstrap: null,
          };
        },
      },
    });

    // Creating a thread binds the exact instanceId
    const thread = await createThread({
      workspace: "/repo/app",
      provider: workSettings,
      instanceId: workClaude.id,
      permissionMode: "auto_edit",
      modelId: "claude-sonnet-4-5",
      reasoningEffort: "high",
    });
    expect(capturedCreateInputs).toHaveLength(1);
    expect(capturedCreateInputs[0]?.instanceId).toBe("claude-work");
    expect(capturedCreateInputs[0]?.provider.instanceId).toBe("claude-work");
    expect(thread.thread.instanceId).toBe("claude-work");
    expect(thread.thread.provider.instanceId).toBe("claude-work");
    expect(thread.thread.provider.provider).toBe("claude");
  });

  test("ComposerToolbar enforces instance modelCatalog capability and ThreadComposerArea renders deleted-instance read-only notice", () => {
    const acpSettings = buildInstanceProviderSettings({
      id: "acp-custom",
      providerKind: "acp",
      displayName: "Local ACP",
      accentColor: "cyan",
      enabled: true,
      builtinDefault: false,
      environment: [],
      config: createDefaultProviderConfig("acp"),
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
      hiddenModels: [],
      favoriteModels: [],
      costMultiplierBps: null,
    });

    // When ACP baseline has modelCatalog: false and no customModels, model picker button is disabled
    const disabledToolbarHtml = renderToStaticMarkup(
      createElement(ComposerToolbar, {
        providerSettings: acpSettings,
        providerCapabilities: DEFAULT_PROVIDER_CAPABILITIES.acp,
        providerLabel: "Local ACP",
        workspacePath: "/repo/app",
        workspaceAvailable: true,
        permissionMode: "read_only",
        modelId: null,
        reasoningEffort: null,
        onPickAttachments: () => {},
        onInsertMention: () => {},
        onInsertSlash: () => {},
        onPermissionModeChange: () => {},
        onExecutionSettingsChange: () => {},
        submitControl: createElement("button", { type: "button" }, "Send"),
      }),
    );
    expect(disabledToolbarHtml).toMatch(
      /data-testid="model-picker-trigger"[^>]*disabled=""|disabled=""[^>]*data-testid="model-picker-trigger"/,
    );

    // Deleted instance renders calm read-only footer preserving thread history readability
    const deletedThread: Thread = {
      id: "t-deleted-inst",
      workspaceId: "ws-1",
      workspace: "/repo/app",
      worktreePath: null,
      worktreeBranch: null,
      executionRootAvailable: true,
      provider: acpSettings,
      instanceId: "acp-custom",
      instanceDisplayName: "Deleted ACP Agent",
      instanceAccentColor: "cyan",
      instanceDeleted: true,
      title: "Old conversation",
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
      permissionMode: "read_only",
      modelId: null,
      reasoningEffort: null,
      pinnedAt: null,
      archivedAt: null,
      createdAt: 1000,
      updatedAt: 2000,
    };

    const deletedFooterHtml = renderToStaticMarkup(
      createElement(ThreadComposerArea, {
        thread: deletedThread,
        workspace: { path: "/repo/app" },
        provider: {
          label: "Deleted ACP Agent",
          onOpenSettings: () => {},
        },
        activity: deriveThreadActivity({
          isArchived: false,
          isInstanceDeleted: true,
          activeTurn: null,
          hasPendingInteraction: false,
          hasPendingRecovery: false,
          workspaceMissing: false,
          exitSettling: false,
          isSubmitting: false,
          isConfirmingRecovery: false,
          isInterrupting: false,
          latestTurnId: null,
          retriedFailedTurnId: null,
          hasSubmitContent: false,
          attachmentsCanSubmit: true,
        }),
        draftState: {
          draft: "",
          truncated: false,
          sendError: null,
          onChange: () => {},
          onDismissTruncated: () => {},
          onDismissSendError: () => {},
        },
        execution: {
          exitSettling: false,
          isSubmitting: false,
          permissionModeUpdating: false,
          onPermissionModeChange: () => {},
          onInterrupt: () => {},
          onSend: () => {},
        },
        lifecycle: {
          canRestoreArchived: false,
          isRestoringArchive: false,
          onRestoreArchived: () => {},
        },
      }),
    );
    expect(deletedFooterHtml).toContain("deleted-instance-composer-readonly");
    expect(deletedFooterHtml).toContain("Deleted ACP Agent");
  });
});
