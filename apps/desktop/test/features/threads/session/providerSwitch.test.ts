import { beforeEach, describe, expect, test } from "bun:test";
import type {
  CommitProviderSwitchResult,
  ProviderCapabilities,
  ProviderCatalogSnapshot,
  ProviderSwitchPreview,
  Thread,
  ThreadContextHandoffRecord,
  ThreadSnapshot,
  Turn,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { installTestTransports } from "#test/support/transportHarness";
import {
  type ComposerAttachmentItem,
  evaluateProviderAttachmentWarnings,
} from "@/features/threads/composer-attachments";
import { ModelPickerContent } from "@/features/threads/composer-catalog/ModelPickerPopover";
import {
  HandoffDividerBody,
  type PendingProviderSwitchDraft,
  SwitchStrip,
  useProviderSwitchStore,
} from "@/features/threads/provider-switch";
import { resolveThreadComposerCapabilities } from "@/features/threads/threadViewProps";
import { buildTurnWorkPresentation } from "@/features/threads/turn/turnWorkModel";
import i18n from "@/i18n";
import { DEFAULT_PROVIDER_CAPABILITIES } from "@/lib/providerDescriptors";
import { MAX_CACHED_THREADS } from "@/lib/utils";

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

  test("SwitchStrip displays route, strategy, toggle, and undo", () => {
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
        fromProviderId: "claude",
        toInstanceId: "codex-a",
        toProviderId: "codex",
        strategy: "full_summary",
        estimatedCarriedTurns: 5,
        estimatedOmittedTurns: 3,
        sameContinuationIdentity: false,
      },
      loadingPreview: false,
      previewError: null,
      committing: false,
      commitError: null,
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
    expect(stripHtml).toContain("data-agent-avatar");
    expect(stripHtml).toContain("Claude Work");
    expect(stripHtml).toContain("Codex Local");
    expect(stripHtml).toContain("gpt-5-codex");
    expect(stripHtml).toContain('data-testid="switch-strip-carry-toggle"');
    expect(stripHtml).toContain('data-testid="switch-strip-undo"');
    expect(stripHtml).toContain("5");
    expect(stripHtml).toContain("3");
    expect(stripHtml).not.toContain("新建外部对话");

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

    // English Layer B terminology omits verbose "reply(s)" and avoids Layer A "turn(s)".
    expect(
      i18n.getFixedT("en-US")("providerSwitch.stripFullSummaryHint", {
        count: 5,
      }),
    ).toBe("Carries 5 recent");
    expect(
      i18n.getFixedT("en-US")("providerSwitch.stripFullSummaryOmittedHint", {
        count: 5,
        omitted: 3,
      }),
    ).toBe("Carries 5 recent (3 omitted)");
  });

  test("HandoffDividerBody renders route, strategy, and expandable verbatim handoff text", () => {
    const record: ThreadContextHandoffRecord = {
      id: "h-1",
      threadId: "t-1",
      turnId: "turn-2",
      fromInstanceId: "claude-a",
      fromProviderId: "claude",
      fromModelId: "claude-sonnet-4",
      toInstanceId: "codex-a",
      toProviderId: "codex",
      toModelId: "gpt-5-codex",
      strategy: "full_summary",
      status: "delivered",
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
          fromProviderId: "claude",
          toInstanceId: "codex-a",
          toProviderId: "codex",
          strategy: "full_summary",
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
    expect(html).toContain('data-testid="handoff-verbatim-panel"');
    expect(html).toContain("Build session ops");

    // Verify delta_resume renders Layer B copy in both SwitchStrip and HandoffDividerBody.
    const deltaDraft: PendingProviderSwitchDraft = {
      targetInstanceId: "claude-a",
      targetProvider: "claude",
      targetProviderKind: "claude",
      targetDisplayName: "Claude Work",
      targetAccentColor: null,
      targetModelId: null,
      targetReasoningEffort: null,
      carryContext: true,
      isRepairMode: false,
      preview: {
        threadId: "t-1",
        fromInstanceId: "codex-a",
        fromProviderId: "codex",
        toInstanceId: "claude-a",
        toProviderId: "claude",
        strategy: "delta_resume",
        estimatedCarriedTurns: 2,
        estimatedOmittedTurns: 0,
        sameContinuationIdentity: false,
      },
      loadingPreview: false,
      previewError: null,
      committing: false,
      commitError: null,
    };
    const deltaStripHtml = renderWithI18n(
      createElement(SwitchStrip, {
        sourceLabel: "Codex Local",
        draft: deltaDraft,
        onToggleCarryContext: () => {},
        onUndo: () => {},
      }),
    );
    const deltaStripText = deltaStripHtml.replace(/<[^>]+>/g, " ");
    expect(deltaStripText).toContain("恢复原对话并同步 2 次新回复");
    expect(deltaStripText).not.toMatch(/\b(turn|cursor)\b/i);

    const deltaDividerHtml = renderWithI18n(
      createElement(HandoffDividerBody, {
        item: {
          kind: "handoff",
          id: "handoff-h-delta",
          handoffId: "h-delta",
          fromInstanceId: "codex-a",
          fromProviderId: "codex",
          toInstanceId: "claude-a",
          toProviderId: "claude",
          strategy: "delta_resume",
          carriedTurnCount: 2,
          omittedTurnCount: 0,
          createdAt: 200,
        },
        expanded: false,
        loading: false,
        error: null,
        record: null,
        onToggleExpand: () => {},
      }),
    );
    expect(deltaDividerHtml).toContain("codex-a → claude-a");
    expect(deltaDividerHtml).toContain("恢复并同步");
    expect(
      i18n.getFixedT("en-US")("providerSwitch.stripDeltaResumeHint", {
        count: 2,
      }),
    ).toBe("Resumes earlier chat and syncs 2 new");
    expect(
      i18n.getFixedT("en-US")("providerSwitch.dividerStrategyDeltaResume"),
    ).toBe("Resumed & synced");
  });

  test("useProviderSwitchStore previews, toggles carryContext, overrides model, cancels, and commits atomically", async () => {
    const previewCalls: Array<{
      carryContext: boolean;
      targetInstanceId: string;
    }> = [];
    const commitCalls: Array<{
      targetModelId?: string | null;
    }> = [];

    const restore = installTestTransports({
      agent: {
        previewProviderSwitch: async (req) => {
          previewCalls.push({
            carryContext: req.carryContext ?? true,
            targetInstanceId: req.targetInstanceId,
          });
          const preview: ProviderSwitchPreview = {
            threadId: req.threadId,
            fromInstanceId: "claude-a",
            fromProviderId: "claude",
            toInstanceId: req.targetInstanceId,
            toProviderId: "codex",
            strategy: req.carryContext ? "full_summary" : "fresh_start",
            estimatedCarriedTurns: req.carryContext ? 3 : 0,
            estimatedOmittedTurns: 0,
            sameContinuationIdentity: false,
          };
          return preview;
        },
        commitProviderSwitch: async (req) => {
          commitCalls.push({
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
                providerConfig: null,
              },
              instanceId: req.targetInstanceId,
              instanceDisplayName: "Codex Local",
              instanceAccentColor: null,
              instanceDeleted: false,
              title: "Switched",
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
              permissionMode: "ask",
              modelId: req.targetModelId ?? null,
              reasoningEffort: req.targetReasoningEffort ?? null,
              pinnedAt: null,
              archivedAt: null,
              createdAt: 1,
              updatedAt: 2,
            },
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
        defaultReasoningEffort: "high",
      });
      expect(
        useProviderSwitchStore.getState().draftsByThread["thread-1"]
          ?.targetReasoningEffort,
      ).toBe("high");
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
      await useProviderSwitchStore.getState().commitSwitch("thread-1");

      expect(commitCalls).toEqual([{ targetModelId: "gpt-5-codex" }]);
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
      modelId: null,
      prompt: "Continue work",
      response: "Continuing",
      status: "completed",
      permissionMode: "ask",
      attachments: [],
      references: [],
      skills: [],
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
          fromProviderId: "claude",
          toInstanceId: "codex-a",
          toProviderId: "codex",
          strategy: "full_summary",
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

  test("commitSwitch blocks concurrent re-entry while first commit IPC is in flight", async () => {
    let resolveCommit!: (value: CommitProviderSwitchResult) => void;
    let commitCallCount = 0;

    const restore = installTestTransports({
      agent: {
        previewProviderSwitch: async (req) => ({
          threadId: req.threadId,
          fromInstanceId: "claude-a",
          fromProviderId: "claude",
          toInstanceId: req.targetInstanceId,
          toProviderId: "codex",
          strategy: "full_summary",
          estimatedCarriedTurns: 2,
          estimatedOmittedTurns: 0,
          sameContinuationIdentity: false,
        }),
        commitProviderSwitch: async () => {
          commitCallCount += 1;
          return new Promise<CommitProviderSwitchResult>((resolve) => {
            resolveCommit = resolve;
          });
        },
      },
    });

    try {
      const store = useProviderSwitchStore.getState();
      await store.startSwitch("thread-dup", {
        instanceId: "codex-a",
        displayName: "Codex Local",
        provider: "codex",
      });

      const first = useProviderSwitchStore
        .getState()
        .commitSwitch("thread-dup");
      const second = useProviderSwitchStore
        .getState()
        .commitSwitch("thread-dup");
      expect(await second).toBeNull();
      expect(commitCallCount).toBe(1);

      resolveCommit({
        thread: {
          id: "thread-dup",
          workspaceId: null,
          workspace: "/tmp/ws",
          worktreePath: null,
          worktreeBranch: null,
          executionRootAvailable: true,
          provider: {
            provider: "codex",
            instanceId: "codex-a",
            executablePath: null,
            serverUrl: null,
            providerConfig: null,
          },
          instanceId: "codex-a",
          instanceDisplayName: "Codex Local",
          instanceAccentColor: null,
          instanceDeleted: false,
          title: "Switched",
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
          permissionMode: "ask",
          modelId: null,
          reasoningEffort: null,
          pinnedAt: null,
          archivedAt: null,
          createdAt: 1,
          updatedAt: 2,
        },
        handoff: null,
      });
      const result = await first;
      expect(result?.thread.id).toBe("thread-dup");
      expect(commitCallCount).toBe(1);
    } finally {
      restore();
    }
  });

  test("resolves target instance live capabilities during a staged switch so attachment inline limits and PDF hints update immediately", () => {
    const claudeThread: Thread = {
      id: "thread-cap-switch",
      workspaceId: "ws-1",
      workspace: "/tmp/ws",
      worktreePath: null,
      worktreeBranch: null,
      executionRootAvailable: true,
      provider: {
        provider: "claude",
        instanceId: "claude",
        executablePath: null,
        serverUrl: null,
        providerConfig: null,
      },
      instanceId: "claude",
      instanceDisplayName: "Claude",
      instanceAccentColor: null,
      instanceDeleted: false,
      title: "Switch capabilities",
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
      permissionMode: "ask",
      modelId: null,
      reasoningEffort: null,
      pinnedAt: null,
      archivedAt: null,
      createdAt: 1,
      updatedAt: 2,
    };

    const frozenClaudeCaps: ProviderCapabilities = {
      ...DEFAULT_PROVIDER_CAPABILITIES.claude,
      imageInline: true,
      pdfInline: true,
      maxInlineAttachmentBytes: 50 * 1024 * 1024,
      maxInlineTotalBytes: 50 * 1024 * 1024,
    };
    const strictAcpCaps: ProviderCapabilities = {
      ...DEFAULT_PROVIDER_CAPABILITIES.acp,
      imageInline: false,
      pdfInline: false,
      maxInlineAttachmentBytes: 2 * 1024 * 1024,
      maxInlineTotalBytes: 2 * 1024 * 1024,
    };
    const tightInlineCaps: ProviderCapabilities = {
      ...DEFAULT_PROVIDER_CAPABILITIES.codex,
      imageInline: true,
      pdfInline: true,
      maxInlineAttachmentBytes: 2 * 1024 * 1024,
      maxInlineTotalBytes: 2 * 1024 * 1024,
    };

    const snapshot: ThreadSnapshot = {
      thread: claudeThread,
      seq: 1,
      turns: [],
      requests: [],
      plan: null,
      notices: [],
      capabilities: frozenClaudeCaps,
      olderCursor: null,
      totalTurnCount: 0,
      hasMoreHistory: false,
      compactionStarting: false,
      queuedFollowups: [],
      followupPauseReason: null,
      pendingImmediateFollowupId: null,
    };

    const instanceCaps: Record<string, ProviderCapabilities> = {
      claude: frozenClaudeCaps,
      "acp-strict": strictAcpCaps,
      "codex-tight": tightInlineCaps,
    };

    const sampleAttachments: ComposerAttachmentItem[] = [
      {
        id: "img-1",
        stagedId: "s-1",
        fileName: "screen.png",
        mimeType: "image/png",
        sizeBytes: 5 * 1024 * 1024,
        source: "picker",
        status: "ready",
        error: null,
        thumbnailDataUrl: null,
        retryInput: {
          kind: "localFile",
          path: "/tmp/screen.png",
          source: "picker",
        },
        order: 1,
      },
      {
        id: "pdf-1",
        stagedId: "s-2",
        fileName: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1 * 1024 * 1024,
        source: "picker",
        status: "ready",
        error: null,
        thumbnailDataUrl: null,
        retryInput: {
          kind: "localFile",
          path: "/tmp/spec.pdf",
          source: "picker",
        },
        order: 2,
      },
    ];

    // Before staging switch: bound Claude capabilities permit 5 MiB image + PDF inline cleanly.
    const beforeCaps = resolveThreadComposerCapabilities(
      claudeThread,
      snapshot,
      null,
      instanceCaps,
    );
    expect(beforeCaps).toEqual(frozenClaudeCaps);
    expect(
      evaluateProviderAttachmentWarnings(sampleAttachments, beforeCaps),
    ).toEqual([]);

    // During staged switch to `acp-strict`: live target capabilities immediately supersede frozen Claude caps.
    const stagedStrictCaps = resolveThreadComposerCapabilities(
      claudeThread,
      snapshot,
      { targetInstanceId: "acp-strict", targetProvider: "acp" },
      instanceCaps,
    );
    expect(stagedStrictCaps).toEqual(strictAcpCaps);
    const strictWarnings = evaluateProviderAttachmentWarnings(
      sampleAttachments,
      stagedStrictCaps,
    );
    expect(strictWarnings.map((w) => w.kind)).toContain("image_path_fallback");
    expect(strictWarnings.map((w) => w.kind)).toContain("pdf_path_fallback");

    // During staged switch to `codex-tight`: live inline byte limits immediately trigger oversized fallback warning.
    const stagedTightCaps = resolveThreadComposerCapabilities(
      claudeThread,
      snapshot,
      { targetInstanceId: "codex-tight", targetProvider: "codex" },
      instanceCaps,
    );
    expect(stagedTightCaps).toEqual(tightInlineCaps);
    const tightWarnings = evaluateProviderAttachmentWarnings(
      sampleAttachments,
      stagedTightCaps,
    );
    expect(tightWarnings).toEqual([
      { kind: "oversized_inline_fallback", limitBytes: 2 * 1024 * 1024 },
    ]);
  });

  test("useProviderSwitchStore caps draftsByThread at MAX_CACHED_THREADS and evicts oldest entry", async () => {
    const restore = installTestTransports({
      agent: {
        previewProviderSwitch: async (req) => ({
          threadId: req.threadId,
          fromInstanceId: "claude-a",
          fromProviderId: "claude",
          toInstanceId: req.targetInstanceId,
          toProviderId: "codex",
          strategy: "full_summary",
          estimatedCarriedTurns: 0,
          estimatedOmittedTurns: 0,
          sameContinuationIdentity: false,
        }),
      },
    });
    try {
      const target = {
        instanceId: "codex-a",
        displayName: "Codex A",
        provider: "codex",
      };
      for (let idx = 0; idx < MAX_CACHED_THREADS; idx += 1) {
        await useProviderSwitchStore
          .getState()
          .startSwitch(`switch-cap-${idx}`, target);
      }
      expect(
        Object.keys(useProviderSwitchStore.getState().draftsByThread),
      ).toHaveLength(MAX_CACHED_THREADS);
      expect(
        useProviderSwitchStore.getState().draftsByThread["switch-cap-0"],
      ).toBeDefined();

      // Re-touching `switch-cap-0` must promote it in LRU order so `switch-cap-1` becomes the eviction victim.
      await useProviderSwitchStore
        .getState()
        .startSwitch("switch-cap-0", target);
      await useProviderSwitchStore
        .getState()
        .startSwitch(`switch-cap-${MAX_CACHED_THREADS}`, target);
      const drafts = useProviderSwitchStore.getState().draftsByThread;
      expect(Object.keys(drafts)).toHaveLength(MAX_CACHED_THREADS);
      expect(drafts["switch-cap-0"]).toBeDefined();
      expect(drafts["switch-cap-1"]).toBeUndefined();
      expect(drafts[`switch-cap-${MAX_CACHED_THREADS}`]).toBeDefined();
    } finally {
      for (let idx = 0; idx <= MAX_CACHED_THREADS; idx += 1) {
        useProviderSwitchStore.getState().cancelSwitch(`switch-cap-${idx}`);
      }
      restore();
    }
  });
});
