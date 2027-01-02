/**
 * Regression tests for archived-thread missing-slot stage recovery in `DesktopStageContent`
 * and re-selection activation in `useNavigationStore`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { threadProjectionStore } from "@/agent/projection";
import {
  DesktopStageContent,
  type DesktopStageSlice,
} from "@/features/shell/DesktopStageContent";
import i18n from "@/i18n";
import { useNavigationStore } from "@/state";

afterEach(() => {
  resetTestTransports();
  threadProjectionStore.getState().reset();
  useNavigationStore.setState({
    activeView: "home",
    activeThreadId: null,
    activeWorkspaceId: null,
  });
});

function makeStage(
  overrides: Partial<DesktopStageSlice> = {},
): DesktopStageSlice {
  return {
    activeView: "home",
    activeThread: null,
    stageThreadId: "archived-1",
    activeThreadProjection: null,
    activeThreadHasStream: false,
    projectedActiveThread: null,
    activeThreadWorkspace: null,
    providerCapabilitiesByInstance: {},
    threadStageMode: "chat",
    ...overrides,
  };
}

function renderStage(stage: DesktopStageSlice): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <DesktopStageContent
        stage={stage}
        composerGitSlot={null}
        traceSearchInputRef={createRef<HTMLInputElement | null>()}
        onBreadcrumbChange={() => {}}
        onRequestDeleteThread={() => {}}
        onOpenCodeComment={() => {}}
      />
    </I18nextProvider>,
  );
}

describe("Archived thread missing-slot stage recovery", () => {
  test("renders recovery error instead of spinning forever when an archived thread lacks a stream slot", () => {
    // No projection and no active stream slot -> must render recovery error, not infinite spinner.
    const missingSlotHtml = renderStage(
      makeStage({
        activeThreadProjection: null,
        activeThreadHasStream: false,
      }),
    );
    expect(missingSlotHtml).toContain('data-testid="thread-stage-error"');
    expect(missingSlotHtml).toContain('data-testid="thread-stage-retry"');
    expect(missingSlotHtml).not.toContain('data-testid="thread-stage-loading"');

    // Stale connecting projection with no backing stream slot -> also renders recovery error.
    const staleConnectingHtml = renderStage(
      makeStage({
        activeThreadProjection: {
          threadId: "archived-1",
          snapshot: null,
          status: "connecting",
          error: null,
          gapRecoveries: 0,
          itemDetails: {},
          itemDetailOrder: [],
          hasNewerHistory: false,
          newerCursor: null,
          loadingOlder: false,
          loadingNewer: false,
          historyError: null,
          anchoredTurnId: null,
          anchorNonce: 0,
        },
        activeThreadHasStream: false,
      }),
    );
    expect(staleConnectingHtml).toContain('data-testid="thread-stage-error"');

    // Genuine live hydration (active stream slot + connecting) still renders the loading fallback.
    const genuineConnectingHtml = renderStage(
      makeStage({
        activeThreadProjection: {
          threadId: "archived-1",
          snapshot: null,
          status: "connecting",
          error: null,
          gapRecoveries: 0,
          itemDetails: {},
          itemDetailOrder: [],
          hasNewerHistory: false,
          newerCursor: null,
          loadingOlder: false,
          loadingNewer: false,
          historyError: null,
          anchoredTurnId: null,
          anchorNonce: 0,
        },
        activeThreadHasStream: true,
      }),
    );
    expect(genuineConnectingHtml).toContain(
      'data-testid="thread-stage-loading"',
    );
    expect(genuineConnectingHtml).not.toContain(
      'data-testid="thread-stage-error"',
    );
  });

  test("retryThreadSubscription recovers an archived thread missing both a stream slot and activeThreadId", async () => {
    let subscribeCalls = 0;
    installTestTransports({
      agent: {
        subscribeThread: async (threadId, onMessage) => {
          subscribeCalls += 1;
          onMessage({
            type: "snapshot",
            snapshot: {
              thread: {
                id: threadId,
                workspaceId: "ws-1",
                workspace: "/repo/pamu",
                worktreePath: null,
                worktreeBranch: null,
                executionRootAvailable: true,
                provider: {
                  provider: "claude",
                  instanceId: "claude",
                  executablePath: null,
                  serverUrl: null,
                },
                instanceId: "claude",
                instanceDisplayName: "Claude",
                instanceAccentColor: "orange",
                instanceDeleted: false,
                title: "Archived thread",
                isTitleLocked: false,
                nativeSessionId: null,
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
                archivedAt: 1_700_000_000_000,
                createdAt: 1_000,
                updatedAt: 2_000,
              },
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
            },
          });
          return { subscriptionId: "sub-arch", unsubscribe: async () => {} };
        },
      },
    });

    expect(threadProjectionStore.getState().activeThreadId).toBeNull();
    expect(
      threadProjectionStore.getState().hasActiveStream("archived-missing-slot"),
    ).toBe(false);

    await threadProjectionStore
      .getState()
      .retryThreadSubscription("archived-missing-slot");

    expect(subscribeCalls).toBe(1);
    expect(threadProjectionStore.getState().activeThreadId).toBe(
      "archived-missing-slot",
    );
    expect(
      threadProjectionStore.getState().hasActiveStream("archived-missing-slot"),
    ).toBe(true);
    expect(
      threadProjectionStore.getState().projections["archived-missing-slot"]
        ?.snapshot?.thread.archivedAt,
    ).toBe(1_700_000_000_000);
  });
});
