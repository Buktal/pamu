/**
 * Unit and store tests for the unified non-destructive rewind workflow:
 * - mode availability & `fork_at_turn` capability gating (ACP/Antigravity)
 * - Q&A turn before a file-editing turn resolving cumulative checkpoint preview
 * - `createRewindDialogStore` submission across all 3 modes + `"Load prompt only"` + TOCTOU refresh
 * - child-thread composer hydration with backend-cloned `StagedAttachment[]`
 * - `RewindDialogBody` static rendering.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Dialog } from "@base-ui/react/dialog";
import type {
  CheckpointRestorePreview,
  ProviderCapabilities,
  RestoreCheckpointResult,
  RewindThreadResult,
  StagedAttachment,
  Thread,
  Turn,
  Workspace,
} from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { createToastCapture } from "#test/support/toastCapture";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import {
  createRewindDialogStore,
  evaluateRewindAvailability,
  RewindDialogBody,
} from "@/features/threads/rewind";
import {
  applyEditAndResendToComposer,
  clearPendingChildThreadComposerHydrations,
  consumeChildThreadComposerHydration,
  type EditAndResendSource,
} from "@/features/threads/submission/editAndResend";
import { useDraftStore, useNavigationStore } from "@/state";

const EXECUTION_ROOT = "/tmp/pamu-rewind-repo";

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-src",
    workspaceId: "ws-1",
    workspace: EXECUTION_ROOT,
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "codex",
      instanceId: "codex-default",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "codex-default",
    instanceDisplayName: "Codex",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Source thread",
    isTitleLocked: false,
    nativeSessionId: "native-1",
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    sideChatParentThreadId: null,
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
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeWorkspace(isGitRepo = true): Workspace {
  return {
    id: "ws-1",
    name: "pamu-rewind-repo",
    path: EXECUTION_ROOT,
    isGitRepo,
    available: true,
    gitBranch: isGitRepo ? "main" : null,
    lastOpenedAt: 1_700_000_000_000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  };
}

function makeCapabilities(forkAtTurn: boolean): ProviderCapabilities {
  return {
    textStreaming: true,
    interrupt: true,
    forkSession: true,
    forkAtTurn,
  } as ProviderCapabilities;
}

function makeTurn(id: string, prompt: string, withCheckpoint: boolean): Turn {
  return {
    id,
    kind: "standard",
    prompt,
    status: "completed",
    items: [],
    references: [],
    skills: [],
    attachments: [],
    startedAt: 1_700_000_000_000,
    completedAt: 1_700_000_001_000,
    checkpoint: withCheckpoint
      ? {
          turnId: id,
          status: "ready",
          executionRoot: EXECUTION_ROOT,
          files: [],
          fileCount: 1,
          additionCount: 2,
          deletionCount: 1,
          filesTruncated: false,
          headChanged: false,
          concurrentSiblingTurn: false,
          errorCode: null,
          errorMessage: null,
          restoredAt: null,
          updatedAt: 1_700_000_001_000,
        }
      : null,
  } as unknown as Turn;
}

function makePreview(turnId: string): CheckpointRestorePreview {
  return {
    threadId: "thread-src",
    turnId,
    executionRoot: EXECUTION_ROOT,
    scope: "cumulative",
    includedTurnIds: [turnId],
    canApply: true,
    blockedReason: null,
    otherActiveThreadCount: 0,
    safeCount: 1,
    externalModifiedCount: 0,
    unavailableCount: 0,
    files: [
      {
        path: "src/app.ts",
        oldPath: null,
        kind: "modified",
        classification: "safe",
        defaultSelected: true,
        additions: 2,
        deletions: 1,
        isBinary: false,
        reason: null,
        sourceTurnId: turnId,
      },
    ],
  };
}

const SAMPLE_SOURCE: EditAndResendSource = {
  turnId: "turn-2",
  prompt: "Fix the rewind flow",
  references: [{ relativePath: "src/app.ts", label: "app.ts", kind: "file" }],
  skills: [],
  attachments: [],
  quotes: [],
};

const CLONED_ATTACHMENT: StagedAttachment = {
  id: "pending-cloned-1",
  fileName: "spec.txt",
  mimeType: "text/plain",
  sizeBytes: 11,
  source: "picker",
  thumbnailDataUrl: null,
};

describe("Unified non-destructive rewind workflow", () => {
  afterEach(() => {
    resetTestTransports();
    clearPendingChildThreadComposerHydrations();
    useComposerAttachmentStore.getState().resetAll();
    useDraftStore.setState({
      threadDrafts: {},
      threadRichDrafts: {},
      threadSendErrors: {},
    });
  });

  test("evaluates availability for Git repos, Q&A turns before edits, and providers without forkAtTurn", () => {
    const thread = makeThread();
    const turns = [
      makeTurn("turn-1", "Explain architecture", false),
      makeTurn("turn-2", "Edit src/app.ts", true),
    ];

    // Q&A turn 1 before file-editing turn 2 still resolves turn 2's cumulative checkpoint.
    const fullAvail = evaluateRewindAvailability({
      thread,
      turns,
      targetTurnId: "turn-1",
      workspace: makeWorkspace(true),
      executionRoot: EXECUTION_ROOT,
      liveCapabilities: makeCapabilities(true),
      hasActiveWork: false,
    });
    expect(fullAvail.isFirstTurn).toBe(true);
    expect(fullAvail.conversationAllowed).toBe(true);
    expect(fullAvail.filesAllowed).toBe(true);
    expect(fullAvail.restorableCheckpoint?.turnId).toBe("turn-2");
    expect(fullAvail.defaultMode).toBe("conversation_and_files");

    // Provider without `forkAtTurn` (e.g. ACP/Antigravity) disables conversation modes cleanly.
    const unsupportedAvail = evaluateRewindAvailability({
      thread,
      turns,
      targetTurnId: "turn-2",
      workspace: makeWorkspace(true),
      executionRoot: EXECUTION_ROOT,
      liveCapabilities: makeCapabilities(false),
      hasActiveWork: false,
    });
    expect(unsupportedAvail.conversationAllowed).toBe(false);
    expect(unsupportedAvail.conversationUnavailableReason).toBe(
      "unsupported_provider",
    );
    expect(unsupportedAvail.filesAllowed).toBe(true);
    expect(unsupportedAvail.defaultMode).toBe("files_only");

    // Non-Git workspace disables file modes and defaults to conversation_only.
    const nonGitAvail = evaluateRewindAvailability({
      thread,
      turns,
      targetTurnId: "turn-2",
      workspace: makeWorkspace(false),
      executionRoot: EXECUTION_ROOT,
      liveCapabilities: makeCapabilities(true),
      hasActiveWork: false,
    });
    expect(nonGitAvail.conversationAllowed).toBe(true);
    expect(nonGitAvail.filesAllowed).toBe(false);
    expect(nonGitAvail.filesUnavailableReason).toBe("not_git_repo");
    expect(nonGitAvail.defaultMode).toBe("conversation_only");
  });

  test("submits conversation_and_files rewind, schedules child hydration, and activates child thread", async () => {
    const rewindCalls: unknown[] = [];
    const childThread = makeThread({
      id: "thread-child",
      forkedFromThreadId: "thread-src",
      forkedFromTurnId: "turn-1",
      forkedFromTurnOrdinal: 1,
    });
    const rewindResult: RewindThreadResult = {
      thread: childThread,
      sourceThreadId: "thread-src",
      targetTurnId: "turn-2",
      sourceTurnId: "turn-1",
      sourceTurnOrdinal: 1,
      createdWorktree: false,
      worktreeBootstrap: null,
      restoreResult: {
        txId: "tx-1",
        threadId: "thread-src",
        turnId: "turn-2",
        scope: "cumulative",
        status: "restored",
        restoredPaths: ["src/app.ts"],
        skippedPaths: [],
        restoredAt: 1_700_000_002_000,
      },
      stagedAttachments: [CLONED_ATTACHMENT],
      skippedAttachmentCount: 0,
    };

    installTestTransports({
      agent: {
        previewCheckpointRestore: async () => makePreview("turn-2"),
        rewindThread: async (req) => {
          rewindCalls.push(req);
          return rewindResult;
        },
      },
    });

    const store = createRewindDialogStore();
    const queryClient = new QueryClient();
    store.getState().openDialog({
      thread: makeThread(),
      turns: [makeTurn("turn-1", "p1", false), makeTurn("turn-2", "p2", true)],
      targetTurnId: "turn-2",
      targetTurnSource: SAMPLE_SOURCE,
      workspace: makeWorkspace(true),
      executionRoot: EXECUTION_ROOT,
      liveCapabilities: makeCapabilities(true),
      hasActiveWork: false,
    });

    await store.getState().loadPreview();
    const outcome = await store.getState().submitRewind(queryClient);

    expect(store.getState().submitError).toBeNull();
    expect(outcome?.kind).toBe("rewound");
    expect(rewindCalls).toHaveLength(1);
    expect(store.getState().open).toBe(false);
    expect(useNavigationStore.getState().activeThreadId).toBe("thread-child");

    const scheduled = consumeChildThreadComposerHydration("thread-child");
    expect(scheduled?.source.prompt).toBe("Fix the rewind flow");
    expect(scheduled?.stagedAttachments).toEqual([CLONED_ATTACHMENT]);
  });

  test("supports files_only, loadPromptOnly fallback, and TOCTOU preview refresh", async () => {
    let previewCalls = 0;
    let restoreCalls = 0;
    const loadedPrompts: EditAndResendSource[] = [];

    installTestTransports({
      agent: {
        previewCheckpointRestore: async () => {
          previewCalls += 1;
          return makePreview("turn-2");
        },
        restoreCheckpoint: async (): Promise<RestoreCheckpointResult> => {
          restoreCalls += 1;
          if (restoreCalls === 1) {
            throw createCommandFailure(
              "checkpoint_conflict_confirmation_required",
              "Conflict detected on disk",
              "err-toctou",
            );
          }
          return {
            txId: "tx-2",
            threadId: "thread-src",
            turnId: "turn-2",
            scope: "cumulative",
            status: "restored",
            restoredPaths: ["src/app.ts"],
            skippedPaths: [],
            restoredAt: 1_700_000_003_000,
          };
        },
      },
    });

    const store = createRewindDialogStore();
    store.getState().openDialog({
      thread: makeThread(),
      turns: [makeTurn("turn-1", "p1", false), makeTurn("turn-2", "p2", true)],
      targetTurnId: "turn-2",
      targetTurnSource: SAMPLE_SOURCE,
      workspace: makeWorkspace(true),
      executionRoot: EXECUTION_ROOT,
      liveCapabilities: makeCapabilities(false),
      hasActiveWork: false,
      onLoadPromptOnly: (src) => loadedPrompts.push(src),
    });

    expect(store.getState().mode).toBe("files_only");
    await store.getState().loadPreview();
    expect(previewCalls).toBe(1);

    // First submit triggers TOCTOU refresh without closing dialog.
    const first = await store.getState().submitRewind();
    expect(first).toBeNull();
    expect(store.getState().open).toBe(true);
    expect(store.getState().toctouRefreshed).toBe(true);
    expect(previewCalls).toBe(2);

    // Second submit succeeds and closes dialog.
    const second = await store.getState().submitRewind();
    expect(second?.kind).toBe("restored_files_only");
    expect(store.getState().open).toBe(false);

    // Re-open and use `"Load prompt only"` fallback.
    store.getState().openDialog({
      thread: makeThread(),
      turns: [makeTurn("turn-1", "p1", false), makeTurn("turn-2", "p2", true)],
      targetTurnId: "turn-2",
      targetTurnSource: SAMPLE_SOURCE,
      workspace: makeWorkspace(true),
      executionRoot: EXECUTION_ROOT,
      liveCapabilities: makeCapabilities(false),
      hasActiveWork: false,
      onLoadPromptOnly: (src) => loadedPrompts.push(src),
    });
    store.getState().loadPromptOnly();
    expect(store.getState().open).toBe(false);
    expect(loadedPrompts).toEqual([SAMPLE_SOURCE]);
  });

  test("hydrates cloned staged attachments into child composer without showing unattached warning", async () => {
    const toasts = createToastCapture();
    try {
      await applyEditAndResendToComposer({
        threadId: "thread-child-attach",
        workspaceId: null,
        worktreePath: null,
        source: {
          ...SAMPLE_SOURCE,
          attachments: [
            {
              id: "att-1",
              fileName: "spec.txt",
              mimeType: "text/plain",
              sizeBytes: 11,
              source: "picker",
              delivery: "path_reference",
              claimedPath: null,
              thumbnailDataUrl: null,
            },
          ],
        },
        stagedAttachments: [CLONED_ATTACHMENT],
        skippedAttachmentCount: 0,
        attachmentsNoticeMessage: "unattached notice",
      });

      const scopeItems =
        useComposerAttachmentStore.getState().scopes["thread-child-attach"] ??
        [];
      expect(scopeItems).toHaveLength(1);
      expect(scopeItems[0]?.stagedId).toBe("pending-cloned-1");
      expect(scopeItems[0]?.status).toBe("ready");
      expect(toasts.toasts).toHaveLength(0);
    } finally {
      toasts.dispose();
    }
  });

  test("renders RewindDialogBody with all 3 modes, destination toggle, and Load prompt only button", () => {
    const availability = evaluateRewindAvailability({
      thread: makeThread(),
      turns: [makeTurn("turn-1", "p1", false), makeTurn("turn-2", "p2", true)],
      targetTurnId: "turn-2",
      workspace: makeWorkspace(true),
      executionRoot: EXECUTION_ROOT,
      liveCapabilities: makeCapabilities(true),
      hasActiveWork: false,
    });

    const html = renderToStaticMarkup(
      <Dialog.Root open>
        <RewindDialogBody
          mode="conversation_and_files"
          target="current_root"
          scope="cumulative"
          availability={availability}
          cumulativeAvailable={false}
          preview={makePreview("turn-2")}
          previewLoading={false}
          previewError={null}
          selectedPaths={new Set(["src/app.ts"])}
          confirmOverwriteConflicts={false}
          submitting={false}
          submitError={null}
          toctouRefreshed={false}
          expandedDiffPath={null}
          inlineDiffMode="restore_preview"
          inlineDiffCache={{}}
          inlineDiffLoading={false}
          inlineDiffError={null}
          hasLoadPromptOnly={true}
          onModeChange={() => {}}
          onTargetChange={() => {}}
          onScopeChange={() => {}}
          onRetryPreview={() => {}}
          onToggleFile={() => {}}
          onSetAllSafeSelected={() => {}}
          onConfirmOverwriteChange={() => {}}
          onToggleExpandedDiff={() => {}}
          onInlineDiffModeChange={() => {}}
          onRetryInlineDiff={() => {}}
          onLoadPromptOnly={() => {}}
          onSubmit={() => {}}
          onCancel={() => {}}
        />
      </Dialog.Root>,
    );

    expect(html).toContain('data-testid="rewind-mode-conversation_and_files"');
    expect(html).toContain('data-testid="rewind-mode-conversation_only"');
    expect(html).toContain('data-testid="rewind-mode-files_only"');
    expect(html).toContain('data-testid="rewind-destination-toggle"');
    expect(html).toContain('data-testid="rewind-load-prompt-only-button"');
    expect(html).toContain('data-testid="rewind-submit-button"');
  });
});
