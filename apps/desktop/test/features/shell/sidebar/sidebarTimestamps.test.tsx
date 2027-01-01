/**
 * Unit and rendering tests for sidebar relative-time clock ticking, visibility pause/resume,
 * running-session timestamp freshness, and SidebarThreadRow timestamp updates.
 */

import { describe, expect, test } from "bun:test";
import type { Thread } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  createRelativeTimeClock,
  resolveSidebarThreadTimestamp,
} from "@/features/shell/sidebar/relativeTimeClock";
import { SidebarThreadRow } from "@/features/shell/sidebar/SidebarThreadRow";
import i18n from "@/i18n";

function makeThread(id: string, updatedAt: number): Thread {
  return {
    id,
    workspaceId: "ws-1",
    workspace: "/tmp/ws-1",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "claude",
      instanceId: "claude-default",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "claude-default",
    instanceDisplayName: "Claude",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Long-running session",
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

function extractTimestampText(html: string): string | null {
  const match = html.match(
    /data-testid="sidebar-thread-timestamp"[^>]*>([^<]*)<\/span>/,
  );
  return match?.[1] ?? null;
}

describe("createRelativeTimeClock", () => {
  test("starts one shared interval for multiple subscribers and cleans up on last unsubscribe", async () => {
    let fakeNow = 1_750_000_000_000;
    let attachCount = 0;
    let detachCount = 0;
    const clock = createRelativeTimeClock({
      intervalMs: 10,
      now: () => fakeNow,
      isHidden: () => false,
      attachResumeListeners: () => {
        attachCount += 1;
        return () => {
          detachCount += 1;
        };
      },
    });

    let callsA = 0;
    let callsB = 0;
    const unsubA = clock.subscribe(() => {
      callsA += 1;
    });
    const unsubB = clock.subscribe(() => {
      callsB += 1;
    });

    expect(attachCount).toBe(1);
    expect(clock.getSnapshot()).toBe(1_750_000_000_000);

    fakeNow += 60_000;
    await Bun.sleep(30);

    expect(callsA).toBeGreaterThanOrEqual(1);
    expect(callsB).toBeGreaterThanOrEqual(1);
    expect(clock.getSnapshot()).toBe(1_750_000_060_000);

    unsubA();
    expect(detachCount).toBe(0);
    unsubB();
    expect(detachCount).toBe(1);

    const callsAfterUnsub = callsA + callsB;
    fakeNow += 60_000;
    await Bun.sleep(30);
    expect(callsA + callsB).toBe(callsAfterUnsub);
  });

  test("pauses ticking while hidden and immediately resyncs on resume", async () => {
    let fakeNow = 1_750_000_000_000;
    let hidden = true;
    const resumeRef: { current: (() => void) | null } = { current: null };
    const clock = createRelativeTimeClock({
      intervalMs: 10,
      now: () => fakeNow,
      isHidden: () => hidden,
      attachResumeListeners: (onResume) => {
        resumeRef.current = onResume;
        return () => {
          resumeRef.current = null;
        };
      },
    });

    let notifyCount = 0;
    const unsubscribe = clock.subscribe(() => {
      notifyCount += 1;
    });

    fakeNow += 120_000;
    await Bun.sleep(30);
    expect(notifyCount).toBe(0);

    hidden = false;
    resumeRef.current?.();
    expect(notifyCount).toBe(1);
    expect(clock.getSnapshot()).toBe(1_750_000_120_000);

    fakeNow += 60_000;
    await Bun.sleep(30);
    expect(notifyCount).toBeGreaterThanOrEqual(2);
    expect(clock.getSnapshot()).toBe(1_750_000_180_000);

    hidden = true;
    resumeRef.current?.();
    const pausedCount = notifyCount;
    fakeNow += 60_000;
    await Bun.sleep(30);
    expect(notifyCount).toBe(pausedCount);

    unsubscribe();
  });
});

describe("resolveSidebarThreadTimestamp and SidebarThreadRow", () => {
  test("keeps running sessions fresh while letting idle, unread, and pending-approval sessions age", () => {
    const updatedAt = 1_750_000_000_000;
    const nowMs = updatedAt + 5 * 60_000;

    expect(resolveSidebarThreadTimestamp(updatedAt, "running", nowMs)).toBe(
      nowMs,
    );
    expect(resolveSidebarThreadTimestamp(updatedAt, "idle", nowMs)).toBe(
      updatedAt,
    );
    expect(
      resolveSidebarThreadTimestamp(updatedAt, "unread-complete", nowMs),
    ).toBe(updatedAt);
    expect(
      resolveSidebarThreadTimestamp(updatedAt, "unread-failed", nowMs),
    ).toBe(updatedAt);
    expect(
      resolveSidebarThreadTimestamp(updatedAt, "pending-approval", nowMs),
    ).toBe(updatedAt);
  });

  test("renders fresh timestamp while running and advances relative time as nowMs ticks", () => {
    const baseTime = 1_750_000_000_000;
    const thread = makeThread("t-clock", baseTime);
    const baseProps = {
      thread,
      isSelected: false,
      locale: "zh-CN",
      onSelect: () => {},
      onRename: async () => true,
      onTogglePin: async () => {},
      onArchive: async () => {},
      onRequestDelete: () => {},
    };

    const runningHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SidebarThreadRow
          {...baseProps}
          liveStatus="running"
          nowMs={baseTime + 8 * 60_000}
        />
      </I18nextProvider>,
    );
    expect(extractTimestampText(runningHtml)).toBe("刚刚");

    const justFinishedHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SidebarThreadRow
          {...baseProps}
          liveStatus="idle"
          nowMs={baseTime + 30_000}
        />
      </I18nextProvider>,
    );
    expect(extractTimestampText(justFinishedHtml)).toBe("刚刚");

    const fiveMinutesLaterHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SidebarThreadRow
          {...baseProps}
          liveStatus="idle"
          nowMs={baseTime + 5 * 60_000}
        />
      </I18nextProvider>,
    );
    expect(extractTimestampText(fiveMinutesLaterHtml)).toBe("5分钟");

    const tenMinutesLaterHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SidebarThreadRow
          {...baseProps}
          liveStatus="idle"
          nowMs={baseTime + 10 * 60_000}
        />
      </I18nextProvider>,
    );
    expect(extractTimestampText(tenMinutesLaterHtml)).toBe("10分钟");
  });

  test("subscribes to the live clock leaf when nowMs is omitted and skips closed row fork evaluation", () => {
    const thread = makeThread("t-live-leaf", Date.now());
    let resolveForkCalls = 0;
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SidebarThreadRow
          thread={thread}
          workspace={{
            id: "ws-1",
            name: "Pamu",
            path: "/tmp/ws-1",
            available: true,
            isGitRepo: true,
            gitBranch: "main",
            lastOpenedAt: 1000,
            defaultInstanceId: null,
            defaultModelId: null,
            defaultPermissionMode: null,
            autoRunWorktreeSetup: false,
          }}
          isSelected={false}
          liveStatus="idle"
          locale="zh-CN"
          resolveForkAvailability={() => {
            resolveForkCalls += 1;
            return {
              allowed: true,
              disabledReasonKey: null,
              requiresTurnFork: false,
            };
          }}
          onSelect={() => {}}
          onRename={async () => true}
          onTogglePin={async () => {}}
          onArchive={async () => {}}
          onRequestDelete={() => {}}
        />
      </I18nextProvider>,
    );

    expect(extractTimestampText(html)).toBeTruthy();
    expect(resolveForkCalls).toBe(0);
  });
});
