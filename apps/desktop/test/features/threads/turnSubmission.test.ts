/**
 * Headless unit tests for `turnSubmission.ts`, verifying the unified composer submission pipeline
 * across Home and Thread strategies, pre-validation double-submit locking, invalid-reference
 * preservation, failure handoff idempotency, retry latching, and recovery continuation without DOM.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type {
  TurnAttachmentMeta,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { threadProjectionStore } from "@/agent/projection";
import {
  HOME_ATTACHMENT_SCOPE,
  useComposerAttachmentStore,
} from "@/features/threads/composer-attachments/composerAttachmentStore";
import {
  handoffFailedHomeSubmission,
  submitComposerTurn,
  submitRecoveryContinuation,
  submitRetryTurn,
  type TurnExecutionSettings,
} from "@/features/threads/submission/turnSubmission";
import {
  TurnSubmitGuard,
  threadSubmitRegistry,
} from "@/features/threads/submission/turnSubmitGuard";
import { useDraftStore, useSettingsStore } from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

const DEFAULT_EXECUTION: TurnExecutionSettings = {
  instanceId: "claude",
  permissionMode: "auto_edit",
  modelId: "claude-opus-4-6",
  reasoningEffort: "high",
};

const SAMPLE_ATTACHMENT: TurnAttachmentMeta = {
  id: "att-1",
  fileName: "spec.png",
  mimeType: "image/png",
  sizeBytes: 1024,
  source: "picker",
  delivery: "inline_image",
  claimedPath: null,
  thumbnailDataUrl: null,
};

const SAMPLE_REFERENCE: WorkspaceReference = {
  relativePath: "src/main.rs",
  label: "main.rs",
  kind: "file",
};

afterEach(() => {
  resetTestTransports();
  resetAppStateForTests();
  useComposerAttachmentStore.setState({ scopes: {}, scopeErrors: {} });
  threadSubmitRegistry.clear("thread-created-1");
});

describe("submitComposerTurn", () => {
  test("blocks concurrent double-submit during async reference validation without firing duplicate sends", async () => {
    const guard = new TurnSubmitGuard(() => "turn-dedup-1");
    let resolveValidation:
      | ((value: WorkspaceReferenceValidation[]) => void)
      | undefined;
    let validationCalls = 0;
    const sentTurns: string[] = [];

    installTestTransports({
      agent: {
        validateWorkspaceReferences: () => {
          validationCalls += 1;
          return new Promise<WorkspaceReferenceValidation[]>((resolve) => {
            resolveValidation = resolve;
          });
        },
        sendTurn: async ({ turnId }) => {
          sentTurns.push(turnId);
        },
      },
      shell: {
        updateDesktopSettings: async (patch) =>
          applySettingsPatch(useSettingsStore.getState().settings, patch),
      },
    });

    const runSubmit = () =>
      submitComposerTurn({
        canSubmit: true,
        guard,
        workspacePath: "/repo",
        workspaceId: "ws-1",
        execution: DEFAULT_EXECUTION,
        readSnapshot: () => ({
          prompt: "Inspect main.rs",
          references: [SAMPLE_REFERENCE],
          richDraft: null,
        }),
        readReadyAttachments: () => [],
        applyReferenceValidations: () => 0,
        resolveTargetThreadId: async () => "thread-1",
        onSubmittingChange: () => {},
        onBeforeSend: () => {},
        onSuccess: () => {},
        onInvalidReferences: () => {},
        onFailure: () => {},
        fallbackError: "send failed",
      });

    const firstPromise = runSubmit();
    const secondResult = await runSubmit();
    expect(secondResult).toEqual({ status: "in_flight" });
    expect(validationCalls).toBe(1);

    // Concurrent retry on the same guard must also be blocked while reference validation is in flight.
    const concurrentRetry = await submitRetryTurn({
      canRetry: true,
      guard,
      threadId: "thread-1",
      failedTurnId: "failed-0",
      failedPrompt: "Retry while validating",
      execution: DEFAULT_EXECUTION,
      pendingRecoveryTurnId: null,
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onLatchRetriedTurn: () => {},
      onDismissRecovery: () => {},
      onFailure: () => {},
      fallbackError: "send failed",
    });
    expect(concurrentRetry).toBe(false);

    resolveValidation?.([
      {
        relativePath: SAMPLE_REFERENCE.relativePath,
        valid: true,
        kind: "file",
        issue: null,
      },
    ]);
    const firstResult = await firstPromise;
    expect(firstResult).toEqual({ status: "sent", threadId: "thread-1" });
    expect(sentTurns).toEqual(["turn-dedup-1"]);
  });

  test("does not misreport a sent turn as failed when onAfterSuccess rejects", async () => {
    const guard = new TurnSubmitGuard(() => "turn-after-err");
    let failureCalled = false;

    installTestTransports({
      agent: {
        sendTurn: async () => {},
      },
      shell: {
        updateDesktopSettings: async (patch) =>
          applySettingsPatch(useSettingsStore.getState().settings, patch),
      },
    });

    const result = await submitComposerTurn({
      canSubmit: true,
      guard,
      workspacePath: "/repo",
      execution: DEFAULT_EXECUTION,
      readSnapshot: () => ({
        prompt: "Send then fail refresh",
        references: [],
        richDraft: null,
      }),
      readReadyAttachments: () => [],
      applyReferenceValidations: () => 0,
      resolveTargetThreadId: async () => "thread-refresh-1",
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onSuccess: () => {},
      onInvalidReferences: () => {},
      onFailure: () => {
        failureCalled = true;
      },
      onAfterSuccess: async () => {
        throw new Error("Transient refresh failure");
      },
      fallbackError: "send failed",
    });

    expect(result).toEqual({ status: "sent", threadId: "thread-refresh-1" });
    expect(failureCalled).toBe(false);
  });

  test("preserves draft and attachments and skips thread creation when references fail validation", async () => {
    const guard = new TurnSubmitGuard(() => "turn-invalid-ref");
    let threadCreated = false;
    let sendCalled = false;
    let persistedDefaults = false;
    let invalidCountSeen = 0;

    installTestTransports({
      agent: {
        validateWorkspaceReferences: async () => [
          {
            relativePath: SAMPLE_REFERENCE.relativePath,
            valid: false,
            kind: "file",
            issue: "missing",
          },
        ],
        sendTurn: async () => {
          sendCalled = true;
        },
      },
      shell: {
        updateDesktopSettings: async (patch) => {
          persistedDefaults = true;
          return applySettingsPatch(
            useSettingsStore.getState().settings,
            patch,
          );
        },
      },
    });

    const result = await submitComposerTurn({
      canSubmit: true,
      guard,
      workspacePath: "/repo",
      workspaceId: "ws-1",
      execution: DEFAULT_EXECUTION,
      readSnapshot: () => ({
        prompt: "Check missing file",
        references: [SAMPLE_REFERENCE],
        richDraft: null,
      }),
      readReadyAttachments: () => [SAMPLE_ATTACHMENT],
      applyReferenceValidations: () => 1,
      resolveTargetThreadId: async () => {
        threadCreated = true;
        return "thread-never";
      },
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onSuccess: () => {},
      onInvalidReferences: (count) => {
        invalidCountSeen = count;
      },
      onFailure: () => {},
      fallbackError: "send failed",
    });

    expect(result).toEqual({
      status: "invalid_references",
      invalidCount: 1,
      validations: [
        {
          relativePath: SAMPLE_REFERENCE.relativePath,
          valid: false,
          kind: "file",
          issue: "missing",
        },
      ],
    });
    expect(invalidCountSeen).toBe(1);
    expect(threadCreated).toBe(false);
    expect(sendCalled).toBe(false);
    expect(persistedDefaults).toBe(false);
  });

  test("re-attaches live history tail, persists execution defaults only on success, and invokes onAfterSuccess", async () => {
    const guard = new TurnSubmitGuard(() => "turn-ok-1");
    const events: string[] = [];
    let persistedCount = 0;

    const projState = threadProjectionStore.getState();
    const jumpSpy = spyOn(projState, "jumpToLatestHistory").mockImplementation(
      async (threadId) => {
        events.push(`tail:${threadId}`);
      },
    );
    threadProjectionStore.setState((prev) => ({
      projections: {
        ...prev.projections,
        "thread-42": {
          threadId: "thread-42",
          snapshot: null,
          status: "live",
          error: null,
          gapRecoveries: 0,
          itemDetails: {},
          itemDetailOrder: [],
          hasNewerHistory: true,
          newerCursor: null,
          loadingOlder: false,
          loadingNewer: false,
          historyError: null,
          anchoredTurnId: null,
          anchorNonce: 0,
        },
      },
    }));

    installTestTransports({
      agent: {
        sendTurn: async (params) => {
          events.push(`send:${params.threadId}:${params.turnId}`);
          expect(params.input?.attachments).toEqual([SAMPLE_ATTACHMENT]);
          expect(params.input?.permissionMode).toBe("auto_edit");
        },
      },
      shell: {
        updateDesktopSettings: async (patch) => {
          persistedCount += 1;
          return applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, patch);
        },
      },
    });

    try {
      const result = await submitComposerTurn({
        canSubmit: true,
        guard,
        workspacePath: "/repo",
        execution: DEFAULT_EXECUTION,
        readSnapshot: () => ({
          prompt: "Summarize changes",
          references: [],
          richDraft: null,
        }),
        readReadyAttachments: () => [SAMPLE_ATTACHMENT],
        applyReferenceValidations: () => 0,
        resolveTargetThreadId: async () => "thread-42",
        onSubmittingChange: (submitting) => {
          events.push(`submitting:${submitting}`);
        },
        onBeforeSend: (threadId) => {
          events.push(`before:${threadId}`);
        },
        onSuccess: (threadId, hasAttachments) => {
          events.push(`success:${threadId}:${hasAttachments}`);
        },
        onInvalidReferences: () => {},
        onFailure: () => {},
        onAfterSuccess: async (threadId) => {
          events.push(`after:${threadId}`);
        },
        fallbackError: "send failed",
      });

      expect(result).toEqual({ status: "sent", threadId: "thread-42" });
      expect(events).toEqual([
        "submitting:true",
        "before:thread-42",
        "tail:thread-42",
        "send:thread-42:turn-ok-1",
        "success:thread-42:true",
        "after:thread-42",
        "submitting:false",
      ]);
      expect(persistedCount).toBe(1);
      expect(
        useSettingsStore.getState().settings.providerInstances.claude,
      ).toMatchObject({
        lastPermissionMode: DEFAULT_EXECUTION.permissionMode,
        lastModelId: DEFAULT_EXECUTION.modelId,
        lastReasoningEffort: DEFAULT_EXECUTION.reasoningEffort,
      });
    } finally {
      jumpSpy.mockRestore();
      await threadProjectionStore.getState().evictThread("thread-42");
    }
  });

  test("hands off failed Home submission to Thread stores and reuses exact turnId on retry", async () => {
    const homeGuard = new TurnSubmitGuard(() => "home-turn-id-9");
    const richDraft = {
      editorStateJson: '{"root":{"type":"root"}}',
      references: [SAMPLE_REFERENCE],
    };
    const observedTurnIds: string[] = [];
    let persistedCount = 0;

    // Seed a Home attachment scope so handoff transfers it cleanly to the created thread.
    useComposerAttachmentStore.setState({
      scopes: {
        [HOME_ATTACHMENT_SCOPE]: [
          {
            id: "local-1",
            stagedId: SAMPLE_ATTACHMENT.id,
            fileName: SAMPLE_ATTACHMENT.fileName,
            mimeType: SAMPLE_ATTACHMENT.mimeType,
            sizeBytes: SAMPLE_ATTACHMENT.sizeBytes,
            source: "picker",
            status: "ready",
            error: null,
            thumbnailDataUrl: null,
            retryInput: {
              kind: "localFile",
              path: "/repo/spec.png",
              source: "picker",
            },
            order: 1,
          },
        ],
      },
    });

    installTestTransports({
      agent: {
        sendTurn: async ({ turnId }) => {
          observedTurnIds.push(turnId);
          throw new Error("Transient IPC disconnect");
        },
      },
      shell: {
        updateDesktopSettings: async (patch) => {
          persistedCount += 1;
          return applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, patch);
        },
      },
    });

    const first = await submitComposerTurn({
      canSubmit: true,
      guard: homeGuard,
      workspacePath: "/repo",
      execution: DEFAULT_EXECUTION,
      readSnapshot: () => ({
        prompt: "First turn",
        references: [],
        richDraft,
      }),
      readReadyAttachments: () => [SAMPLE_ATTACHMENT],
      applyReferenceValidations: () => 0,
      resolveTargetThreadId: async () => "thread-created-1",
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onSuccess: () => {},
      onInvalidReferences: () => {},
      onFailure: (message, ctx) => {
        if (ctx.threadId && ctx.submission) {
          handoffFailedHomeSubmission({
            threadId: ctx.threadId,
            submission: ctx.submission,
            richDraft: ctx.richDraft,
            hasAttachments: ctx.hasAttachments,
            errorMessage: message,
          });
        }
      },
      fallbackError: "send failed",
    });

    expect(first).toEqual({
      status: "failed",
      message: "Transient IPC disconnect",
    });
    expect(persistedCount).toBe(0);
    expect(useDraftStore.getState().threadDrafts["thread-created-1"]).toBe(
      "First turn",
    );
    expect(
      useDraftStore.getState().threadRichDrafts["thread-created-1"],
    ).toEqual(richDraft);
    expect(
      useComposerAttachmentStore.getState().scopes["thread-created-1"]?.length,
    ).toBe(1);

    installTestTransports({
      agent: {
        sendTurn: async ({ turnId }) => {
          observedTurnIds.push(turnId);
        },
      },
      shell: {
        updateDesktopSettings: async (patch) => {
          persistedCount += 1;
          return applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, patch);
        },
      },
    });

    // Retry from ThreadView using the shared registry guard: exact same turnId is sent.
    const retry = await submitComposerTurn({
      canSubmit: true,
      guard: threadSubmitRegistry.get("thread-created-1"),
      workspacePath: "/repo",
      execution: DEFAULT_EXECUTION,
      readSnapshot: () => ({
        prompt: useDraftStore.getState().threadDrafts["thread-created-1"] ?? "",
        references: [],
        richDraft:
          useDraftStore.getState().threadRichDrafts["thread-created-1"] ?? null,
      }),
      readReadyAttachments: () => [SAMPLE_ATTACHMENT],
      applyReferenceValidations: () => 0,
      resolveTargetThreadId: async () => "thread-created-1",
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onSuccess: () => {},
      onInvalidReferences: () => {},
      onFailure: () => {},
      fallbackError: "send failed",
    });

    expect(retry).toEqual({ status: "sent", threadId: "thread-created-1" });
    expect(observedTurnIds).toEqual(["home-turn-id-9", "home-turn-id-9"]);
    expect(persistedCount).toBe(1);
  });
});

describe("submitRetryTurn & submitRecoveryContinuation", () => {
  test("latches retried failed turn, persists execution defaults, and dismisses pending recovery", async () => {
    const guard = new TurnSubmitGuard(() => "retry-turn-2");
    const latched: string[] = [];
    const dismissed: string[] = [];
    let persistedCount = 0;

    installTestTransports({
      agent: {
        sendTurn: async ({ input, turnId }) => {
          expect(input.prompt).toBe("Retry me");
          expect(turnId).toBe("retry-turn-2");
        },
      },
      shell: {
        updateDesktopSettings: async (patch) => {
          persistedCount += 1;
          return applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, patch);
        },
      },
    });

    const ok = await submitRetryTurn({
      canRetry: true,
      guard,
      threadId: "thread-r",
      failedTurnId: "failed-1",
      failedPrompt: "Retry me",
      execution: DEFAULT_EXECUTION,
      pendingRecoveryTurnId: "rec-1",
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onLatchRetriedTurn: (id) => latched.push(id),
      onDismissRecovery: (id) => dismissed.push(id),
      onFailure: () => {},
      fallbackError: "send failed",
    });

    expect(ok).toBe(true);
    expect(latched).toEqual(["failed-1"]);
    expect(dismissed).toEqual(["rec-1"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(persistedCount).toBe(1);
  });

  test("submits recovery continuation on latest tail, enforces synchronous double-submit lock, and reports failure without dismissing banner", async () => {
    const guard = new TurnSubmitGuard(() => "recovery-guard-1");
    const dismissed: string[] = [];
    const errors: string[] = [];
    const recovery = {
      turnId: "interrupted-1",
      previousStatus: "running" as const,
      hasNativeSession: true,
      wasNeverStarted: false,
      resumePrompt: "Continue safely",
      reason: "interrupted_by_restart",
    };

    installTestTransports({
      agent: {
        sendTurn: async () => {
          throw new Error("Provider offline");
        },
      },
      shell: {
        updateDesktopSettings: async (patch) =>
          applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, patch),
      },
    });

    const failed = await submitRecoveryContinuation({
      canConfirm: true,
      guard,
      threadId: "thread-rec",
      pendingRecovery: recovery,
      execution: DEFAULT_EXECUTION,
      onConfirmingChange: () => {},
      onBeforeSend: () => {},
      onDismissRecovery: (id) => dismissed.push(id),
      onFailure: (message) => errors.push(message),
      fallbackError: "fallback",
    });
    expect(failed).toBe(false);
    expect(dismissed).toEqual([]);
    expect(errors).toEqual(["Provider offline"]);

    let releaseSend: (() => void) | undefined;
    let sendCalls = 0;
    installTestTransports({
      agent: {
        sendTurn: async ({ input }) => {
          sendCalls += 1;
          expect(input.prompt).toBe("Continue safely");
          await new Promise<void>((resolve) => {
            releaseSend = resolve;
          });
        },
      },
      shell: {
        updateDesktopSettings: async (patch) =>
          applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, patch),
      },
    });

    const firstConfirm = submitRecoveryContinuation({
      canConfirm: true,
      guard,
      threadId: "thread-rec",
      pendingRecovery: recovery,
      execution: DEFAULT_EXECUTION,
      onConfirmingChange: () => {},
      onBeforeSend: () => {},
      onDismissRecovery: (id) => dismissed.push(id),
      onFailure: (message) => errors.push(message),
      fallbackError: "fallback",
    });

    // Same-frame second click before React commits `isConfirmingRecovery = true` is blocked synchronously.
    const duplicateConfirm = await submitRecoveryContinuation({
      canConfirm: true,
      guard,
      threadId: "thread-rec",
      pendingRecovery: recovery,
      execution: DEFAULT_EXECUTION,
      onConfirmingChange: () => {},
      onBeforeSend: () => {},
      onDismissRecovery: (id) => dismissed.push(id),
      onFailure: (message) => errors.push(message),
      fallbackError: "fallback",
    });
    expect(duplicateConfirm).toBe(false);

    releaseSend?.();
    expect(await firstConfirm).toBe(true);
    expect(sendCalls).toBe(1);
    expect(dismissed).toEqual(["interrupted-1"]);
  });
});
