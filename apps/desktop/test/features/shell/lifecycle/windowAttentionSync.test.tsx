/**
 * Unit and integration tests for OS unread badge derivation/sync, dynamic window title
 * resolution/sync, and `pamu://host-wake` local relative-time & cached quota countdown refresh
 * with strictly zero background network or CLI quota polling.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import "@/i18n";
import type {
  HostWakeEvent,
  ProviderRuntimeStatusItem,
  QuotaWindowSlot,
  Thread,
  Workspace,
} from "@pamu/contracts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  createEventChannel,
  installTestTransports,
} from "#test/support/transportHarness";
import { ProviderQuotaAndFailureRows } from "@/features/providers/ProviderQuotaAndFailureRows";
import {
  resolveWindowTitleContext,
  subscribeHostWakeClockSync,
  subscribeUnreadBadgeSync,
  useWindowTitleSync,
} from "@/features/shell/lifecycle";
import { SidebarThreadRow } from "@/features/shell/sidebar/SidebarThreadRow";
import { ModelPickerInstanceList } from "@/features/threads/composer-catalog/ModelPickerSections";
import i18n from "@/i18n";
import {
  createRelativeTimeClock,
  useCountdownNow,
  useRelativeTimeNow,
} from "@/lib/clock";
import { countUnreadAttentionThreads, useThreadActivityStore } from "@/state";

// Creates a minimal DOM container accepted by `react-dom/client` `createRoot` for hook harnesses.
function createHookContainer(): HTMLElement {
  const ownerDocument = {
    nodeType: 9,
    defaultView: null,
    addEventListener() {},
    removeEventListener() {},
  };
  return {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    textContent: "",
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLElement;
}

function makeThread(
  id: string,
  title: string | null,
  updatedAt = 1_750_000_000_000,
): Thread {
  return {
    id,
    workspaceId: "ws-1",
    workspace: "/repos/pamu",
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
    title,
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
    archivedAt: null,
    createdAt: updatedAt,
    updatedAt,
  };
}

function makeWorkspace(id: string, name: string): Workspace {
  return {
    id,
    name,
    path: `/repos/${name}`,
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1_750_000_000_000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  };
}

let activeRoot: Root | null = null;
let previousActFlag: unknown;
let hadWindow = false;
let previousWindow: unknown;

// Null-rendering harness mounting `useWindowTitleSync` at module scope for React lint compliance.
function WindowTitleSyncHarness({
  contextTitle,
}: {
  contextTitle: string | null;
}) {
  useWindowTitleSync(contextTitle);
  return null;
}

// Null-rendering harness sampling both shared wall clocks on every render.
function SharedClockProbe({
  onSample,
}: {
  onSample: (sample: { relativeNow: number; countdownNow: number }) => void;
}) {
  const relativeNow = useRelativeTimeNow();
  const countdownNow = useCountdownNow(true);
  onSample({ relativeNow, countdownNow });
  return null;
}

beforeEach(async () => {
  const globals = globalThis as Record<string, unknown>;
  previousActFlag = globals.IS_REACT_ACT_ENVIRONMENT;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  hadWindow = "window" in globals;
  previousWindow = globals.window;
  if (!hadWindow) {
    const windowTarget = new EventTarget();
    globals.window = {
      event: undefined,
      HTMLIFrameElement: class {},
      addEventListener: windowTarget.addEventListener.bind(windowTarget),
      removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
      dispatchEvent: windowTarget.dispatchEvent.bind(windowTarget),
    };
  }
  resetAppStateForTests();
  await i18n.changeLanguage("en-US");
});

afterEach(async () => {
  try {
    if (activeRoot) {
      const root = activeRoot;
      activeRoot = null;
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    const globals = globalThis as Record<string, unknown>;
    if (previousActFlag === undefined) {
      delete globals.IS_REACT_ACT_ENVIRONMENT;
    } else {
      globals.IS_REACT_ACT_ENVIRONMENT = previousActFlag;
    }
    if (hadWindow) {
      globals.window = previousWindow;
    } else {
      delete globals.window;
    }
    resetAppStateForTests();
    await i18n.changeLanguage("zh-CN");
  }
});

describe("OS unread badge derivation and host sync", () => {
  test("counts unique pending approvals and unread outcomes, excludes merely running threads, and clears on read/dismiss", () => {
    const badgeCalls: number[] = [];
    installTestTransports({
      shell: {
        setUnreadBadge: async (count) => {
          badgeCalls.push(count);
        },
      },
    });

    const dispose = subscribeUnreadBadgeSync();
    try {
      // Initial sync always reconciles host badge to 0.
      expect(badgeCalls).toEqual([0]);

      // Merely running threads do NOT raise the unread badge.
      useThreadActivityStore.setState({
        runningThreadIds: { "t-running": true },
      });
      expect(
        countUnreadAttentionThreads(useThreadActivityStore.getState()),
      ).toBe(0);
      expect(badgeCalls).toEqual([0]);

      // Pending approval on a primary thread raises badge to 1.
      useThreadActivityStore.setState({
        pendingApprovalThreadIds: { "t-approval": true },
      });
      expect(badgeCalls).toEqual([0, 1]);

      // Pending approval on a side-chat thread maps to its distinct parent primary thread, raising badge to 2.
      useThreadActivityStore
        .getState()
        .syncSideChatApproval("side-1", true, "parent-1");
      expect(badgeCalls).toEqual([0, 1, 2]);

      // A second side-chat approval under an already-counted primary thread must NOT double-count.
      useThreadActivityStore
        .getState()
        .syncSideChatApproval("side-on-approval", true, "t-approval");
      expect(badgeCalls).toEqual([0, 1, 2]);

      // Unread failed and unread completed threads increment unique count.
      useThreadActivityStore.setState((state) => ({
        unreadOutcomeByThreadId: {
          ...state.unreadOutcomeByThreadId,
          "t-failed": "failed",
          "t-done": "completed",
        },
        unreadOrder: ["t-failed", "t-done"],
      }));
      expect(badgeCalls).toEqual([0, 1, 2, 4]);

      // Duplicate primary threads (primary approval + unread, or side-chat parent + unread) still count once.
      useThreadActivityStore.setState((state) => ({
        unreadOutcomeByThreadId: {
          ...state.unreadOutcomeByThreadId,
          "t-approval": "completed",
          "parent-1": "completed",
        },
        unreadOrder: [...state.unreadOrder, "t-approval", "parent-1"],
      }));
      expect(badgeCalls).toEqual([0, 1, 2, 4]);

      // Reading unread threads decrements the badge count cleanly while preserving active approvals.
      useThreadActivityStore
        .getState()
        .markThreadsViewed(["t-failed", "t-done", "t-approval", "parent-1"]);
      expect(badgeCalls).toEqual([0, 1, 2, 4, 2]);

      // Clearing primary t-approval also removes its mapped side-chat approval; clearing side-1 drops badge to 0.
      useThreadActivityStore.getState().clearThreadActivity("t-approval");
      expect(badgeCalls).toEqual([0, 1, 2, 4, 2, 1]);
      useThreadActivityStore.getState().syncSideChatApproval("side-1", false);
      expect(badgeCalls).toEqual([0, 1, 2, 4, 2, 1, 0]);

      // Dispose stops further host badge calls.
      dispose();
      useThreadActivityStore.setState({
        pendingApprovalThreadIds: { "t-after-dispose": true },
      });
      expect(badgeCalls).toEqual([0, 1, 2, 4, 2, 1, 0]);
    } finally {
      dispose();
    }
  });
});

describe("dynamic main window title resolution and host sync", () => {
  test("resolves thread title, workspace fallback, rename updates, and Home/Settings/Schedules fallback to null", () => {
    const wsAlpha = makeWorkspace("ws-a", "Alpha");
    const wsBeta = makeWorkspace("ws-b", "Beta");

    expect(
      resolveWindowTitleContext({
        activeView: "home",
        showOnboarding: false,
        activeThread: makeThread("t-1", "Refactor IPC"),
        activeWorkspace: wsAlpha,
      }),
    ).toBe("Refactor IPC");

    // Untitled thread falls back to active workspace name.
    expect(
      resolveWindowTitleContext({
        activeView: "home",
        showOnboarding: false,
        activeThread: makeThread("t-2", "   "),
        activeWorkspace: wsBeta,
      }),
    ).toBe("Beta");

    // Untitled thread with no workspace falls back to bare `Pamu` (`null`).
    expect(
      resolveWindowTitleContext({
        activeView: "home",
        showOnboarding: false,
        activeThread: makeThread("t-3", null),
        activeWorkspace: null,
      }),
    ).toBeNull();

    // Returning to Home (`activeThread = null`), Settings, Schedules, or Onboarding falls back to `Pamu`.
    for (const params of [
      {
        activeView: "home" as const,
        showOnboarding: false,
        activeThread: null,
        activeWorkspace: wsAlpha,
      },
      {
        activeView: "settings" as const,
        showOnboarding: false,
        activeThread: makeThread("t-1", "Refactor IPC"),
        activeWorkspace: wsAlpha,
      },
      {
        activeView: "schedules" as const,
        showOnboarding: false,
        activeThread: makeThread("t-1", "Refactor IPC"),
        activeWorkspace: wsAlpha,
      },
      {
        activeView: "home" as const,
        showOnboarding: true,
        activeThread: makeThread("t-1", "Refactor IPC"),
        activeWorkspace: wsAlpha,
      },
    ]) {
      expect(resolveWindowTitleContext(params)).toBeNull();
    }
  });

  test("useWindowTitleSync dispatches deduplicated host title updates across switch, rename, and Home return", async () => {
    const titles: Array<string | null> = [];
    installTestTransports({
      shell: {
        setWindowTitle: async (title) => {
          titles.push(title);
        },
      },
    });

    activeRoot = createRoot(createHookContainer());
    await act(async () => {
      activeRoot?.render(
        createElement(WindowTitleSyncHarness, { contextTitle: null }),
      );
    });
    expect(titles).toEqual([null]);

    // Switch to a titled thread.
    await act(async () => {
      activeRoot?.render(
        createElement(WindowTitleSyncHarness, { contextTitle: "Fix OAuth" }),
      );
    });
    expect(titles).toEqual([null, "Fix OAuth"]);

    // Unchanged re-render does not emit a duplicate IPC call.
    await act(async () => {
      activeRoot?.render(
        createElement(WindowTitleSyncHarness, { contextTitle: "Fix OAuth" }),
      );
    });
    expect(titles).toEqual([null, "Fix OAuth"]);

    // Rename active thread updates window title immediately.
    await act(async () => {
      activeRoot?.render(
        createElement(WindowTitleSyncHarness, {
          contextTitle: "Fix OAuth PKCE",
        }),
      );
    });
    expect(titles).toEqual([null, "Fix OAuth", "Fix OAuth PKCE"]);

    // Return to Home falls back to `null` (`Pamu`).
    await act(async () => {
      activeRoot?.render(
        createElement(WindowTitleSyncHarness, { contextTitle: null }),
      );
    });
    expect(titles).toEqual([null, "Fix OAuth", "Fix OAuth PKCE", null]);
  });
});

describe("pamu://host-wake local clock and cached quota countdown refresh", () => {
  test("createRelativeTimeClock.notifyWake refreshes subscribers immediately even mid-interval", () => {
    let fakeNow = 1_750_000_000_000;
    const clock = createRelativeTimeClock({
      intervalMs: 60_000,
      now: () => fakeNow,
      isHidden: () => true,
      attachResumeListeners: () => () => {},
    });
    let notifications = 0;
    const unsub = clock.subscribe(() => {
      notifications += 1;
    });
    try {
      expect(clock.getSnapshot()).toBe(1_750_000_000_000);
      fakeNow = 1_750_000_900_000;
      clock.notifyWake(fakeNow);
      expect(notifications).toBe(1);
      expect(clock.getSnapshot()).toBe(1_750_000_900_000);
    } finally {
      unsub();
    }
  });

  test("pamu://host-wake recalculates relative timestamps and cached quota countdowns with ZERO runtime/network quota calls", async () => {
    const wakeChannel = createEventChannel<HostWakeEvent>();
    // Fail-loud transport stub: ONLY `subscribeHostWake` is permitted.
    // Any call to `getRuntimeStatus`, `probeInstance`, or any network/CLI command throws immediately!
    installTestTransports({
      shell: {
        subscribeHostWake: wakeChannel.subscribe,
      },
    });

    const stopWakeSync = subscribeHostWakeClockSync();
    await Promise.resolve();

    let latestRelativeNow = 0;
    let latestCountdownNow = 0;
    const handleSample = (sample: {
      relativeNow: number;
      countdownNow: number;
    }) => {
      latestRelativeNow = sample.relativeNow;
      latestCountdownNow = sample.countdownNow;
    };

    activeRoot = createRoot(createHookContainer());
    try {
      await act(async () => {
        activeRoot?.render(
          createElement(SharedClockProbe, { onSample: handleSample }),
        );
      });

      const baseNow = latestRelativeNow;
      const quotaResetAt = baseNow + 60 * 60 * 1_000; // resets in 1h 0m from baseNow
      const thread = makeThread("t-wake", "Wake test", baseNow);
      const quotaSlots: QuotaWindowSlot[] = [
        {
          windowId: "five_hour",
          label: "5h",
          usedPercent: 40,
          resetAtMs: quotaResetAt,
        },
      ];
      const runtimeItem: ProviderRuntimeStatusItem = {
        instanceId: "claude",
        displayName: "Claude",
        provider: "claude",
        enabled: true,
        available: true,
        unavailableKind: null,
        statusMessage: null,
        latestModelId: null,
        lastProbeAtMs: null,
        quotaWindows: quotaSlots,
        lastFailure: null,
      };

      const renderBeforeWake = () => ({
        sidebar: renderToStaticMarkup(
          createElement(
            I18nextProvider,
            { i18n },
            createElement(SidebarThreadRow, {
              thread,
              isSelected: false,
              liveStatus: "idle",
              locale: "en-US",
              nowMs: latestRelativeNow,
              onSelect: () => {},
              onRename: async () => true,
              onTogglePin: async () => {},
              onArchive: async () => {},
              onRequestDelete: () => {},
            }),
          ),
        ),
        settingsQuota: renderToStaticMarkup(
          createElement(
            I18nextProvider,
            { i18n },
            createElement(ProviderQuotaAndFailureRows, {
              runtimeItem,
              nowMs: latestCountdownNow,
            }),
          ),
        ),
        switcherQuota: renderToStaticMarkup(
          createElement(
            I18nextProvider,
            { i18n },
            createElement(ModelPickerInstanceList, {
              switcher: {
                currentInstanceId: "claude",
                options: [
                  {
                    instanceId: "claude",
                    displayName: "Claude",
                    provider: "claude",
                    providerKind: "claude",
                    quotaWindows: quotaSlots,
                  },
                ],
                onSelectInstance: () => {},
              },
              nowMs: latestCountdownNow,
              onBack: () => {},
            }),
          ),
        ),
      });

      const before = renderBeforeWake();
      expect(before.sidebar).toContain("now");
      expect(before.settingsQuota).toContain("1h 0m");
      expect(before.switcherQuota).toContain("1h 0m");

      // Simulate 15-minute OS sleep/wake broadcast arriving from desktop host.
      const wakeWallTime = baseNow + 15 * 60 * 1_000;
      await act(async () => {
        wakeChannel.emit({
          wallTimeMs: wakeWallTime,
          sleepDeltaMs: 15 * 60 * 1_000,
        });
      });

      expect(latestRelativeNow).toBe(wakeWallTime);
      expect(latestCountdownNow).toBe(wakeWallTime);

      const after = renderBeforeWake();
      expect(after.sidebar).toContain("15m");
      expect(after.settingsQuota).toContain("45m");
      expect(after.switcherQuota).toContain("45m");
    } finally {
      stopWakeSync();
    }
  });
});
