import { beforeEach, describe, expect, test } from "bun:test";
import type {
  CommitProviderSwitchResult,
  ProviderCatalogSnapshot,
  ProviderSwitchPreview,
  ThreadContextHandoffRecord,
  Turn,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { ModelPickerContent } from "@/features/composer/catalog/ModelPickerPopover";
import {
  HandoffDividerBody,
  PendingHandoffPreviewDivider,
  type PendingProviderSwitchDraft,
  SwitchStrip,
  useProviderSwitchStore,
} from "@/features/provider-switch";
import { buildTurnWorkPresentation } from "@/features/threads/turn/turnWorkModel";
import i18n from "@/i18n";
import { installTestTransports } from "../../support/transportHarness";

function renderWithI18n(node: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));
}

const EMPTY_CATALOG: ProviderCatalogSnapshot = {
  models: [
    {
      id: "claude-sonnet-4",
      displayName: "Claude Sonnet 4",
      description: "Balanced",
      supportsVision: true,
      effortLevels: ["low", "medium", "high"],
      defaultEffort: "medium",
      contextWindow: null,
    },
  ],
  slashCommands: [],
  fetchedAt: 1_000,
  stale: false,
  error: null,
};

describe("provider switch & transparent handoff UI", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    useProviderSwitchStore.getState().reset();
  });

  test("ModelPickerContent renders clickable provider switch trigger and cascading instance list", () => {
    const switcher = {
      currentInstanceId: "claude-a",
      options: [
        {
          instanceId: "claude-a",
          displayName: "Claude Work",
          provider: "claude",
          dotClass: "bg-success",
        },
        {
          instanceId: "codex-a",
          displayName: "Codex Local",
          provider: "codex",
          dotClass: "bg-info",
        },
      ],
      disabled: false,
      disabledReason: null,
      onSelectInstance: () => {},
    };

    const modelsHtml = renderWithI18n(
      createElement(ModelPickerContent, {
        providerLabel: "Claude Work",
        snapshot: EMPTY_CATALOG,
        isLoading: false,
        isRefreshing: false,
        modelId: "claude-sonnet-4",
        reasoningEffort: "medium",
        effortShortcutLabel: "Ctrl+T",
        onSelectModel: () => {},
        onSelectEffort: () => {},
        onRefresh: () => {},
        providerSwitcher: switcher,
      }),
    );
    expect(modelsHtml).toContain(
      'data-testid="model-picker-provider-switch-trigger"',
    );
    expect(modelsHtml).toContain("Claude Work");

    const instancesHtml = renderWithI18n(
      createElement(ModelPickerContent, {
        providerLabel: "Claude Work",
        snapshot: EMPTY_CATALOG,
        isLoading: false,
        isRefreshing: false,
        modelId: "claude-sonnet-4",
        reasoningEffort: "medium",
        effortShortcutLabel: "Ctrl+T",
        onSelectModel: () => {},
        onSelectEffort: () => {},
        onRefresh: () => {},
        providerSwitcher: switcher,
        initialView: "instances",
      }),
    );
    expect(instancesHtml).toContain('data-testid="model-picker-instance-list"');
    expect(instancesHtml).toContain(
      'data-testid="provider-switch-option-claude-a"',
    );
    expect(instancesHtml).toContain(
      'data-testid="provider-switch-option-codex-a"',
    );
    expect(instancesHtml).toContain("Codex Local");
  });

  test("SwitchStrip and PendingHandoffPreviewDivider display route, strategy, toggle, undo, and active subagent warning", () => {
    const draft: PendingProviderSwitchDraft = {
      targetInstanceId: "codex-a",
      targetDisplayName: "Codex Local",
      targetProvider: "codex",
      targetModelId: "gpt-5-codex",
      targetReasoningEffort: null,
      carryContext: true,
      isRepairMode: false,
      preview: {
        threadId: "t-1",
        fromInstanceId: "claude-a",
        fromProvider: "claude",
        toInstanceId: "codex-a",
        toProvider: "codex",
        strategy: "full_summary",
        willReuseExistingBinding: false,
        activeSubagentCount: 2,
        estimatedCarriedTurns: 5,
        estimatedOmittedTurns: 3,
        sameContinuationIdentity: false,
      },
      loadingPreview: false,
      previewError: null,
      committing: false,
      commitError: null,
      subagentConfirmOpen: false,
    };

    const stripHtml = renderWithI18n(
      createElement(SwitchStrip, {
        sourceLabel: "Claude Work",
        draft,
        onToggleCarryContext: () => {},
        onUndo: () => {},
      }),
    );
    expect(stripHtml).toContain('data-testid="provider-switch-strip"');
    expect(stripHtml).toContain("Claude Work");
    expect(stripHtml).toContain("Codex Local");
    expect(stripHtml).toContain("gpt-5-codex");
    expect(stripHtml).toContain('data-testid="switch-strip-carry-toggle"');
    expect(stripHtml).toContain('data-testid="switch-strip-undo"');
    expect(stripHtml).toContain('data-testid="switch-strip-subagent-warning"');
    expect(stripHtml).toContain("5");
    expect(stripHtml).toContain("3");

    const repairStripHtml = renderWithI18n(
      createElement(SwitchStrip, {
        sourceLabel: "Deleted Claude",
        draft: { ...draft, isRepairMode: true },
        onToggleCarryContext: () => {},
        onUndo: () => {},
      }),
    );
    expect(repairStripHtml).toContain('data-testid="provider-switch-strip"');
    expect(repairStripHtml).not.toContain('data-testid="switch-strip-undo"');

    const previewHtml = renderWithI18n(
      createElement(PendingHandoffPreviewDivider, {
        sourceLabel: "Claude Work",
        draft,
      }),
    );
    expect(previewHtml).toContain('data-testid="handoff-pending-preview"');
    expect(previewHtml).toContain("Claude Work → Codex Local");
  });

  test("HandoffDividerBody renders route, strategy, delivery badge, and expandable verbatim handoff text", () => {
    const record: ThreadContextHandoffRecord = {
      id: "h-1",
      threadId: "t-1",
      turnId: "turn-2",
      fromInstanceId: "claude-a",
      fromProvider: "claude",
      fromModelId: "claude-sonnet-4",
      toInstanceId: "codex-a",
      toProvider: "codex",
      toModelId: "gpt-5-codex",
      strategy: "full_summary",
      deliveryMode: "native_inject",
      deliveryStatus: "injected",
      carriedTurnCount: 4,
      omittedTurnCount: 1,
      carriedText:
        "<earlier_conversation>\nUser: Build session ops\n</earlier_conversation>",
      createdAt: 100,
      completedAt: 120,
    };

    const html = renderWithI18n(
      createElement(HandoffDividerBody, {
        item: {
          kind: "handoff",
          id: "handoff-h-1",
          handoffId: "h-1",
          fromInstanceId: "claude-a",
          fromProvider: "claude",
          toInstanceId: "codex-a",
          toProvider: "codex",
          strategy: "full_summary",
          deliveryMode: "native_inject",
          carriedTurnCount: 4,
          omittedTurnCount: 1,
          createdAt: 100,
        },
        expanded: true,
        loading: false,
        error: null,
        record,
        onToggleExpand: () => {},
      }),
    );
    expect(html).toContain('data-testid="handoff-divider"');
    expect(html).toContain("claude-a → codex-a");
    expect(html).toContain("原生注入");
    expect(html).toContain('data-testid="handoff-verbatim-panel"');
    expect(html).toContain("Build session ops");
  });

  test("useProviderSwitchStore previews, toggles carryContext, overrides model, cancels, and commits atomically", async () => {
    const previewCalls: Array<{
      carryContext: boolean;
      targetInstanceId: string;
    }> = [];
    const commitCalls: Array<{
      forceCancelSubagents: boolean;
      targetModelId?: string | null;
    }> = [];

    const restore = installTestTransports({
      agent: {
        previewProviderSwitch: async (req) => {
          previewCalls.push({
            carryContext: req.carryContext,
            targetInstanceId: req.targetInstanceId,
          });
          const preview: ProviderSwitchPreview = {
            threadId: req.threadId,
            fromInstanceId: "claude-a",
            fromProvider: "claude",
            toInstanceId: req.targetInstanceId,
            toProvider: "codex",
            strategy: req.carryContext ? "full_summary" : "fresh_start",
            willReuseExistingBinding: false,
            activeSubagentCount: 1,
            estimatedCarriedTurns: req.carryContext ? 3 : 0,
            estimatedOmittedTurns: 0,
            sameContinuationIdentity: false,
          };
          return preview;
        },
        commitProviderSwitch: async (req) => {
          commitCalls.push({
            forceCancelSubagents: req.forceCancelSubagents,
            targetModelId: req.targetModelId,
          });
          return {
            thread: {
              id: req.threadId,
              workspaceId: null,
              workspace: "/tmp/ws",
              worktreePath: null,
              worktreeBranch: null,
              executionRootAvailable: true,
              provider: {
                provider: "codex",
                instanceId: req.targetInstanceId,
                executablePath: null,
                serverUrl: null,
                driverConfig: null,
              },
              instanceId: req.targetInstanceId,
              instanceDisplayName: "Codex Local",
              instanceAccentColor: null,
              instanceDeleted: false,
              title: "Switched",
              titleLocked: false,
              nativeSession: null,
              activeBindingId: null,
              bindingCount: 1,
              forkedFromThreadId: null,
              forkedFromTurnId: null,
              forkedFromTurnOrdinal: null,
              importedFromNative: false,
              importSourceProvider: null,
              importHistoryTruncated: false,
              importedAt: null,
              contextUsage: null,
              contextUsagePending: false,
              permissionMode: "ask",
              modelId: req.targetModelId ?? null,
              reasoningEffort: req.targetReasoningEffort ?? null,
              pinnedAt: null,
              archivedAt: null,
              createdAt: 1,
              updatedAt: 2,
            },
            binding: null,
            handoff: null,
          } satisfies CommitProviderSwitchResult;
        },
      },
    });

    try {
      const store = useProviderSwitchStore.getState();
      await store.startSwitch("thread-1", {
        instanceId: "codex-a",
        displayName: "Codex Local",
        provider: "codex",
      });
      expect(
        useProviderSwitchStore.getState().draftsByThread["thread-1"]?.preview
          ?.strategy,
      ).toBe("full_summary");

      await useProviderSwitchStore
        .getState()
        .setCarryContext("thread-1", false);
      expect(
        useProviderSwitchStore.getState().draftsByThread["thread-1"]?.preview
          ?.strategy,
      ).toBe("fresh_start");
      expect(previewCalls).toHaveLength(2);

      useProviderSwitchStore.getState().setTargetExecutionSettings("thread-1", {
        modelId: "gpt-5-codex",
        reasoningEffort: "high",
      });
      await useProviderSwitchStore
        .getState()
        .commitSwitch("thread-1", { forceCancelSubagents: true });

      expect(commitCalls).toEqual([
        { forceCancelSubagents: true, targetModelId: "gpt-5-codex" },
      ]);
      expect(
        useProviderSwitchStore.getState().draftsByThread["thread-1"],
      ).toBeUndefined();
    } finally {
      restore();
    }
  });

  test("buildTurnWorkPresentation projects handoff TurnItem into a standalone handoff segment", () => {
    const turn: Turn = {
      id: "turn-9",
      kind: "standard",
      ordinal: 9,
      instanceId: "codex-a",
      provider: "codex",
      bindingId: null,
      prompt: "Continue work",
      response: "Continuing",
      status: "completed",
      permissionMode: "ask",
      attachments: [],
      references: [],
      queue: null,
      error: null,
      failure: null,
      checkpoint: null,
      startedAt: 100,
      completedAt: 200,
      items: [
        {
          kind: "handoff",
          id: "handoff-1",
          handoffId: "h-9",
          fromInstanceId: "claude-a",
          fromProvider: "claude",
          toInstanceId: "codex-a",
          toProvider: "codex",
          strategy: "delta_since_last_seen",
          deliveryMode: "native_inject",
          carriedTurnCount: 2,
          omittedTurnCount: 0,
          createdAt: 100,
        },
        {
          kind: "assistant_text",
          id: "text-1",
          text: "Continuing",
          createdAt: 150,
        },
      ],
    };
    const presentation = buildTurnWorkPresentation(turn);
    expect(presentation.segments.some((seg) => seg.kind === "handoff")).toBe(
      true,
    );
  });
});
