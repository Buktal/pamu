/**
 * Regression tests for archived-thread missing-slot stage recovery in `DesktopStageContent`
 * and re-selection activation in `useNavigationStore`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { useStore } from "zustand";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  MAX_CONCURRENT_PROJECTION_STREAMS,
  threadProjectionStore,
} from "@/agent/projection";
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

function StreamProbe({
  threadId,
  onObserved,
}: {
  threadId: string;
  onObserved: (value: boolean) => void;
}) {
  const hasStream = useStore(threadProjectionStore, (state) =>
    Boolean(state.activeStreamIds[threadId]),
  );
  onObserved(hasStream);
  return null;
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

  test("notifies Zustand activeStreamIds subscribers immediately on slot removal and LRU eviction without snapshot changes", async () => {
    installTestTransports({
      agent: {
        subscribeThread: async (threadId) => ({
          subscriptionId: `sub-${threadId}`,
          unsubscribe: async () => {},
        }),
      },
    });

    const observed: boolean[] = [];
    const recordObserved = (value: boolean) => {
      observed.push(value);
    };

    const originalWindow = globalThis.window;
    const prevAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;
    Object.defineProperty(globalThis, "window", {
      value: {
        event: undefined,
        document: { activeElement: null },
        HTMLIFrameElement: class FakeIFrame {},
      },
      configurable: true,
      writable: true,
    });
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;

    const host = {
      nodeType: 1,
      tagName: "DIV",
      nodeName: "DIV",
      ownerDocument: {
        nodeType: 9,
        defaultView: null,
        addEventListener() {},
        removeEventListener() {},
      },
      childNodes: [],
      firstChild: null,
      lastChild: null,
      textContent: "",
      appendChild() {},
      removeChild() {},
      insertBefore() {},
      addEventListener() {},
      removeEventListener() {},
    } as unknown as HTMLElement;
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          createElement(StreamProbe, {
            threadId: "slot-reactive-1",
            onObserved: recordObserved,
          }),
        );
      });
      expect(observed[observed.length - 1]).toBe(false);

      // Acquiring a lease creates the slot and flips activeStreamIds reactively.
      let releaseFirst: () => void = () => {};
      await act(async () => {
        releaseFirst = threadProjectionStore
          .getState()
          .retainThreadLease("slot-reactive-1");
      });
      expect(observed[observed.length - 1]).toBe(true);
      const projectionBeforeRelease =
        threadProjectionStore.getState().projections["slot-reactive-1"];

      // Releasing the lease calls detachAndCloseSlot WITHOUT altering projections[id], yet must re-render false.
      await act(async () => {
        releaseFirst();
      });
      expect(
        threadProjectionStore.getState().projections["slot-reactive-1"],
      ).toBe(projectionBeforeRelease);
      expect(observed[observed.length - 1]).toBe(false);

      // Re-acquiring and triggering LRU eviction via MAX_CONCURRENT_PROJECTION_STREAMS also flips false reactively.
      const disposers: Array<() => void> = [];
      await act(async () => {
        disposers.push(
          threadProjectionStore.getState().retainThreadLease("slot-reactive-1"),
        );
      });
      expect(observed[observed.length - 1]).toBe(true);

      await act(async () => {
        for (let i = 0; i < MAX_CONCURRENT_PROJECTION_STREAMS; i += 1) {
          disposers.push(
            threadProjectionStore
              .getState()
              .retainThreadLease(`slot-filler-${i}`),
          );
        }
      });
      expect(
        threadProjectionStore.getState().hasActiveStream("slot-reactive-1"),
      ).toBe(false);
      expect(observed[observed.length - 1]).toBe(false);

      for (const dispose of disposers) dispose();
    } finally {
      await act(async () => {
        root.unmount();
      });
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        Object.defineProperty(globalThis, "window", {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
      }
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = prevAct;
    }
  });
});
