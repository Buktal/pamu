/**
 * Regression tests for thread instance-bound execution defaults (Spec Review A2)
 * and pre-connect composer capability fallback for Generic ACP threads (Spec Review A6).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import type {
  CreateProviderInstanceInput,
  DesktopSettings,
  ProviderInstanceConfig,
  Thread,
} from "@pamu/contracts";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import { compileCreateInstanceInput } from "@/features/providers/config/providerFieldSchema";
import { deriveThreadActivity } from "@/features/threads/submission/threadActivityModel";
import { ThreadComposerArea } from "@/features/threads/ThreadComposerArea";
import {
  resolveThreadComposerCapabilities,
  resolveThreadExecutionInstanceId,
} from "@/features/threads/threadViewProps";
import { useSettingsStore } from "@/state";
import {
  applySettingsPatch,
  createDefaultBuiltinInstances,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

function makeThread(overrides: Partial<Thread>): Thread {
  return {
    id: "thread-1",
    workspaceId: "ws-1",
    workspace: "/repo",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    title: "Test Thread",
    isTitleLocked: false,
    provider: {
      provider: "claude",
      instanceId: "claude",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "claude",
    instanceDisplayName: "Claude Code",
    instanceAccentColor: "orange",
    instanceDeleted: false,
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
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

afterEach(() => {
  resetAppStateForTests();
});

describe("Thread instance-bound execution defaults & pre-connect capability fallback", () => {
  test("persists thread execution defaults onto the bound instanceId (secondary built-in & Generic ACP) without overwriting default built-ins", async () => {
    resetAppStateForTests();
    let persisted: DesktopSettings = {
      ...DEFAULT_DESKTOP_SETTINGS,
      providerInstances: createDefaultBuiltinInstances(),
    };
    let seq = 1;
    installTestTransports({
      shell: {
        createProviderInstance: async (
          input: CreateProviderInstanceInput,
        ): Promise<ProviderInstanceConfig> => {
          const id =
            input.id?.trim() || `${input.providerKind}-custom-${seq++}`;
          const created: ProviderInstanceConfig = {
            id,
            providerKind: input.providerKind,
            displayName: input.displayName,
            accentColor: input.accentColor ?? null,
            enabled: input.enabled ?? true,
            builtinDefault: false,
            environment: [],
            config: input.config,
            lastPermissionMode: null,
            lastModelId: null,
            lastReasoningEffort: null,
            hiddenModels: [],
            favoriteModels: [],
            costMultiplierBps: null,
          };
          persisted = {
            ...persisted,
            providerInstances: {
              ...persisted.providerInstances,
              [id]: created,
            },
          };
          return created;
        },
        updateDesktopSettings: async (patch) => {
          persisted = applySettingsPatch(persisted, patch);
          return persisted;
        },
      },
    });
    const store = useSettingsStore.getState();

    const workClaude = await store.createProviderInstance(
      compileCreateInstanceInput({
        providerKind: "claude",
        displayName: "Claude Work",
        accentColor: "blue",
        homePath: "/home/dev/.claude-work",
        serverUrl: "",
        commandPath: "",
        commandArgs: [],
      }),
    );
    const customAcp = await store.createProviderInstance(
      compileCreateInstanceInput({
        providerKind: "acp",
        displayName: "Custom ACP Agent",
        accentColor: "rose",
        homePath: "",
        serverUrl: "",
        commandPath: "/opt/acp-agent",
        commandArgs: ["--stdio"],
      }),
    );
    if (!workClaude || !customAcp) {
      throw new Error("expected created provider instances");
    }

    const workThread = makeThread({
      instanceId: workClaude.id,
      provider: {
        provider: "claude",
        instanceId: workClaude.id,
        executablePath: null,
        serverUrl: null,
        providerConfig: workClaude.config,
      },
      permissionMode: "auto_edit",
      modelId: "claude-opus-4-6",
      reasoningEffort: "high",
    });
    const acpThread = makeThread({
      id: "thread-acp",
      instanceId: customAcp.id,
      provider: {
        provider: "acp",
        instanceId: customAcp.id,
        executablePath: "/opt/acp-agent",
        serverUrl: null,
        providerConfig: customAcp.config,
      },
      permissionMode: "read_only",
      modelId: "custom-acp-model",
      reasoningEffort: null,
    });

    const workTargetId = resolveThreadExecutionInstanceId(workThread);
    const acpTargetId = resolveThreadExecutionInstanceId(acpThread);
    expect(workTargetId).toBe(workClaude.id);
    expect(acpTargetId).toBe(customAcp.id);

    await useSettingsStore
      .getState()
      .setProviderExecutionDefaults(workTargetId, {
        lastPermissionMode: workThread.permissionMode,
        lastModelId: workThread.modelId,
        lastReasoningEffort: workThread.reasoningEffort,
      });
    await useSettingsStore
      .getState()
      .setProviderExecutionDefaults(acpTargetId, {
        lastPermissionMode: acpThread.permissionMode,
        lastModelId: acpThread.modelId,
        lastReasoningEffort: acpThread.reasoningEffort,
      });

    const instances = useSettingsStore.getState().settings.providerInstances;
    // Default built-in `claude` instance must remain untouched.
    expect(instances.claude?.lastModelId).toBeNull();
    expect(instances.claude?.lastPermissionMode).toBeNull();
    // Secondary built-in `claude-work` received its own execution defaults.
    expect(instances[workClaude.id]?.lastModelId).toBe("claude-opus-4-6");
    expect(instances[workClaude.id]?.lastPermissionMode).toBe("auto_edit");
    expect(instances[workClaude.id]?.lastReasoningEffort).toBe("high");
    // Generic ACP instance received its own execution defaults instead of being dropped.
    expect(instances[customAcp.id]?.lastModelId).toBe("custom-acp-model");
    expect(instances[customAcp.id]?.lastPermissionMode).toBe("read_only");
  });

  test("falls back to conservative driver capabilities before snapshot capabilities arrive so Generic ACP disables modelCatalog until negotiated", () => {
    const acpThread = makeThread({
      id: "thread-acp-preconnect",
      instanceId: "acp-1",
      provider: {
        provider: "acp",
        instanceId: "acp-1",
        executablePath: "/opt/acp",
        serverUrl: null,
        providerConfig: null,
      },
    });
    const fallbackCaps = resolveThreadComposerCapabilities(acpThread, null);
    expect(fallbackCaps.modelCatalog).toBe(false);
    expect(fallbackCaps.slashCommands).toBe(false);
    expect(fallbackCaps.hotSwitchModel).toBe(false);

    const idleActivity = deriveThreadActivity({
      isArchived: false,
      isInstanceDeleted: false,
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
    });

    // Rendering ThreadComposerArea with resolved pre-connect ACP capabilities disables the model picker trigger.
    const preConnectHtml = renderToStaticMarkup(
      createElement(ThreadComposerArea, {
        thread: acpThread,
        workspace: { path: "/repo" },
        provider: { label: "Custom ACP", capabilities: fallbackCaps },
        activity: idleActivity,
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
    expect(preConnectHtml).toMatch(
      /<button[^>]*data-testid="model-picker-trigger"[^>]*disabled=""|<button[^>]*disabled=""[^>]*data-testid="model-picker-trigger"/,
    );

    // Once negotiated capabilities arrive with `modelCatalog: true`, the picker trigger becomes enabled.
    const negotiatedCaps = resolveThreadComposerCapabilities(acpThread, {
      thread: acpThread,
      seq: 1,
      turns: [],
      totalTurnCount: 0,
      olderCursor: null,
      hasMoreHistory: false,
      requests: [],
      plan: null,
      notices: [],
      capabilities: {
        ...fallbackCaps,
        modelCatalog: true,
        hotSwitchModel: true,
      },
      compactionStarting: false,
      queuedFollowups: [],
      followupPauseReason: null,
      pendingImmediateFollowupId: null,
    });
    expect(negotiatedCaps.modelCatalog).toBe(true);
    const negotiatedHtml = renderToStaticMarkup(
      createElement(ThreadComposerArea, {
        thread: acpThread,
        workspace: { path: "/repo" },
        provider: { label: "Custom ACP", capabilities: negotiatedCaps },
        activity: idleActivity,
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
    expect(negotiatedHtml).toContain('data-testid="model-picker-trigger"');
    expect(negotiatedHtml).not.toMatch(
      /<button[^>]*data-testid="model-picker-trigger"[^>]*disabled=""|<button[^>]*disabled=""[^>]*data-testid="model-picker-trigger"/,
    );
  });
});
