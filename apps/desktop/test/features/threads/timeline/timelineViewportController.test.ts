/**
 * Headless unit tests for `TimelineViewportController` using an in-memory `TimelineViewportPort`:
 * pin/unpin precedence, programmatic scroll suppression, streaming auto-follow, prepend scroll-height
 * compensation, thread-switch save & deferred restore, anchored-turn jumps, and Mod+F search jumps.
 */

import { describe, expect, test } from "bun:test";
import type { Turn } from "@pamu/contracts";
import { ThreadViewMemory } from "@/features/threads/threadViewMemory";
import {
  buildTimelineRows,
  findTimelineMatches,
  partitionTimelineRows,
} from "@/features/threads/timeline/timelineModel";
import { TimelineRowHeightCache } from "@/features/threads/timeline/timelineRowHeightCache";
import {
  ANCHOR_HIGHLIGHT_CLEAR_MS,
  TimelineViewportController,
  type TimelineViewportPort,
} from "@/features/threads/timeline/timelineViewportController";
import { buildActiveMarkdownFindTarget } from "@/features/threads/timeline/useTimelineSearchSync";

// Builds a Turn fixture with optional streaming status for viewport controller tests.
function makeTurn(
  id: string,
  prompt: string,
  response: string,
  status: Turn["status"] = "completed",
): Turn {
  return {
    id,
    kind: "standard",
    ordinal: 1,
    instanceId: null,
    provider: null,
    modelId: null,
    prompt,
    response,
    status,
    permissionMode: "read_only",
    attachments: [],
    references: [],
    queue: null,
    error: null,
    items: response
      ? [
          {
            kind: "assistant_text",
            id: `text-${id}`,
            text: response,
            createdAt: 1000,
          },
        ]
      : [],
    failure: null,
    checkpoint: null,
    startedAt: 1000,
    completedAt: status === "completed" ? 1100 : null,
  };
}

interface FakePortOptions {
  clientHeight?: number;
  scrollHeight?: number;
  scrollTop?: number;
  /** Optional hook invoked synchronously on setScrollTop to test re-entrant scroll suppression. */
  onSyncScroll?: () => void;
}

// Creates a deterministic in-memory TimelineViewportPort with manual animation-frame and timer queues.
function createFakeTimelineViewportPort(options: FakePortOptions = {}) {
  let clientHeight = options.clientHeight ?? 500;
  let scrollHeight = options.scrollHeight ?? 2000;
  let scrollTop = options.scrollTop ?? 0;

  let nextFrameId = 1;
  const frames = new Map<number, () => void>();
  let nextTimerId = 1;
  const timers = new Map<number, { ms: number; callback: () => void }>();

  const frozenScrollCalls: Array<{ index: number; align: "center" | "auto" }> =
    [];
  const liveTailScrollCalls: Array<{
    rowKey: string;
    block: "center" | "nearest";
  }> = [];
  const searchTargetCalls: Array<{ rowKey: string; targetId: string | null }> =
    [];
  let remeasureCalls = 0;

  // Clamps scrollTop to browser bounds [0, max(0, scrollHeight - clientHeight)].
  const clampScrollTop = (value: number): number => {
    const maxTop = Math.max(0, scrollHeight - clientHeight);
    return Math.max(0, Math.min(value, maxTop));
  };

  const port: TimelineViewportPort = {
    getScrollMetrics() {
      return { scrollTop, clientHeight, scrollHeight };
    },
    setScrollTop(nextTop) {
      scrollTop = clampScrollTop(nextTop);
      options.onSyncScroll?.();
      return scrollTop;
    },
    scrollFrozenRowToIndex(index, align) {
      frozenScrollCalls.push({ index, align });
      scrollTop = clampScrollTop(index * 120);
    },
    scrollLiveTailRowIntoView(rowKey, block) {
      liveTailScrollCalls.push({ rowKey, block });
      scrollTop = clampScrollTop(scrollHeight - clientHeight);
      return true;
    },
    scrollSearchTargetIntoView(rowKey, targetId) {
      searchTargetCalls.push({ rowKey, targetId });
      scrollTop = clampScrollTop(scrollTop + 40);
      return true;
    },
    remeasureFrozenRows() {
      remeasureCalls += 1;
    },
    requestAnimationFrame(callback) {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(handle) {
      frames.delete(handle);
    },
    setTimeout(callback, ms) {
      const id = nextTimerId++;
      timers.set(id, { ms, callback });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(handle) {
      timers.delete(handle as unknown as number);
    },
  };

  return {
    port,
    frozenScrollCalls,
    liveTailScrollCalls,
    searchTargetCalls,
    get scrollTop() {
      return scrollTop;
    },
    get scrollHeight() {
      return scrollHeight;
    },
    get remeasureCalls() {
      return remeasureCalls;
    },
    get pendingFrameCount() {
      return frames.size;
    },
    get pendingTimerCount() {
      return timers.size;
    },
    setMetrics(next: {
      scrollTop?: number;
      clientHeight?: number;
      scrollHeight?: number;
    }) {
      if (next.clientHeight !== undefined) clientHeight = next.clientHeight;
      if (next.scrollHeight !== undefined) scrollHeight = next.scrollHeight;
      if (next.scrollTop !== undefined) {
        scrollTop = clampScrollTop(next.scrollTop);
      } else {
        scrollTop = clampScrollTop(scrollTop);
      }
    },
    // Runs all currently queued animation frames (one generation, matching browser rAF cadence).
    flushAnimationFrames() {
      const batch = [...frames.entries()];
      frames.clear();
      for (const [, cb] of batch) {
        cb();
      }
    },
    // Runs all queued timers.
    flushTimers() {
      const batch = [...timers.entries()];
      timers.clear();
      for (const [, entry] of batch) {
        entry.callback();
      }
    },
  };
}

describe("TimelineViewportController", () => {
  test("unpins on user upward scroll, wheel, and keyboard while ignoring programmatic scroll and IME", () => {
    const fake = createFakeTimelineViewportPort({
      clientHeight: 500,
      scrollHeight: 2000,
      scrollTop: 1500,
    });
    const memory = new ThreadViewMemory();
    const heightCache = new TimelineRowHeightCache();
    const pinChanges: boolean[] = [];

    const controller = new TimelineViewportController({
      port: fake.port,
      memory,
      heightCache,
      initialThreadId: "thread-1",
      onPinnedChange: (pinned) => pinChanges.push(pinned),
    });

    // Initial layout sync pins to bottom (scrollTop = 1500).
    controller.syncLayout({
      threadId: "thread-1",
      frozenRowKeys: ["t-1:user", "t-1:assistant"],
      totalSize: 2000,
      rowCount: 2,
      tailSignature: "t-1:assistant:10:completed",
    });
    expect(controller.getPinnedToBottom()).toBe(true);
    expect(fake.scrollTop).toBe(1500);

    // Programmatic scroll event arriving before rAF keeps pin intact.
    controller.handleScroll({
      hasMoreHistory: false,
      loadingOlder: false,
      hasAnchoredTurn: false,
    });
    expect(controller.getPinnedToBottom()).toBe(true);

    // After rAF clears expected programmatic scroll, upward user scroll immediately unpins.
    fake.flushAnimationFrames();
    fake.setMetrics({ scrollTop: 1100 });
    controller.handleScroll({
      hasMoreHistory: false,
      loadingOlder: false,
      hasAnchoredTurn: false,
    });
    expect(controller.getPinnedToBottom()).toBe(false);
    expect(pinChanges).toEqual([false]);
    expect(memory.getScroll("thread-1")).toEqual({
      pinnedToBottom: false,
      scrollTop: 1100,
    });

    // Manual scrollToBottom re-pins.
    controller.scrollToBottom();
    expect(controller.getPinnedToBottom()).toBe(true);
    expect(fake.scrollTop).toBe(1500);
    expect(pinChanges).toEqual([false, true]);

    // Upward key during IME composition must NOT unpin; non-composing PageUp unpins immediately.
    controller.handleKeyDown("PageUp", true);
    expect(controller.getPinnedToBottom()).toBe(true);
    controller.handleKeyDown("PageUp", false);
    expect(controller.getPinnedToBottom()).toBe(false);

    // Re-pin then test upward wheel vs downward wheel.
    controller.scrollToBottom();
    expect(controller.getPinnedToBottom()).toBe(true);
    controller.handleWheel(120);
    expect(controller.getPinnedToBottom()).toBe(true);
    controller.handleWheel(-40);
    expect(controller.getPinnedToBottom()).toBe(false);

    controller.dispose();
  });

  test("auto-follows streaming growth while pinned and stays unpinned once user scrolls up", () => {
    const fake = createFakeTimelineViewportPort({
      clientHeight: 500,
      scrollHeight: 1000,
    });
    const memory = new ThreadViewMemory();
    const heightCache = new TimelineRowHeightCache();

    const controller = new TimelineViewportController({
      port: fake.port,
      memory,
      heightCache,
      initialThreadId: "thread-stream",
    });

    controller.syncLayout({
      threadId: "thread-stream",
      frozenRowKeys: ["t-1:user"],
      totalSize: 500,
      rowCount: 2,
      tailSignature: "t-1:assistant:20:running",
    });
    expect(fake.scrollTop).toBe(500);

    // Streaming delta grows live-tail height -> controller keeps viewport at bottom and caches height.
    fake.setMetrics({ scrollHeight: 1400 });
    controller.handleLiveTailResize([{ key: "t-1:assistant", height: 420 }]);
    expect(fake.scrollTop).toBe(900);
    expect(heightCache.get("t-1:assistant")).toBe(420);

    // Additional text delta via syncLayout continues following bottom.
    fake.setMetrics({ scrollHeight: 1800 });
    controller.syncLayout({
      threadId: "thread-stream",
      frozenRowKeys: ["t-1:user"],
      totalSize: 500,
      rowCount: 2,
      tailSignature: "t-1:assistant:180:running",
    });
    expect(fake.scrollTop).toBe(1300);

    // User scrolls up to read earlier output -> streaming deltas must NOT hijack scrollTop.
    fake.flushAnimationFrames();
    fake.setMetrics({ scrollTop: 300 });
    controller.handleScroll({
      hasMoreHistory: false,
      loadingOlder: false,
      hasAnchoredTurn: false,
    });
    expect(controller.getPinnedToBottom()).toBe(false);

    fake.setMetrics({ scrollHeight: 2400 });
    controller.handleLiveTailResize([{ key: "t-1:assistant", height: 900 }]);
    controller.syncLayout({
      threadId: "thread-stream",
      frozenRowKeys: ["t-1:user"],
      totalSize: 500,
      rowCount: 2,
      tailSignature: "t-1:assistant:500:running",
    });
    expect(fake.scrollTop).toBe(300);
    expect(heightCache.get("t-1:assistant")).toBe(900);
  });

  test("compensates prepend height without jumping and suppresses autoload during compensation frame", () => {
    const fake = createFakeTimelineViewportPort({
      clientHeight: 500,
      scrollHeight: 1500,
    });
    const memory = new ThreadViewMemory();
    const heightCache = new TimelineRowHeightCache();
    let loadOlderCount = 0;

    const controller = new TimelineViewportController({
      port: fake.port,
      memory,
      heightCache,
      initialThreadId: "thread-hist",
      onLoadOlderHistory: () => {
        loadOlderCount += 1;
      },
    });

    const initialKeys = [
      "t-3:user",
      "t-3:assistant",
      "t-4:user",
      "t-4:assistant",
    ];
    controller.syncLayout({
      threadId: "thread-hist",
      frozenRowKeys: initialKeys,
      totalSize: 1500,
      rowCount: 4,
      tailSignature: "t-4:assistant:50:completed",
    });
    fake.flushAnimationFrames();

    // User scrolls near top -> triggers autoload once.
    fake.setMetrics({ scrollTop: 80 });
    controller.handleScroll({
      hasMoreHistory: true,
      loadingOlder: false,
      hasAnchoredTurn: false,
    });
    expect(controller.getPinnedToBottom()).toBe(false);
    expect(loadOlderCount).toBe(1);

    // Older history page prepends 2 rows (+900px total height): reading position shifts from 80 -> 980.
    fake.setMetrics({ scrollHeight: 2400 });
    controller.syncLayout({
      threadId: "thread-hist",
      frozenRowKeys: ["t-1:user", "t-1:assistant", ...initialKeys],
      totalSize: 2400,
      rowCount: 6,
      tailSignature: "t-4:assistant:50:completed",
    });
    expect(fake.scrollTop).toBe(980);

    // Even if a scroll event fires during the compensation frame near top, autoload is suppressed.
    controller.handleScroll({
      hasMoreHistory: true,
      loadingOlder: false,
      hasAnchoredTurn: false,
    });
    expect(loadOlderCount).toBe(1);

    // After the suppression rAF finishes, scrolling back to the new top triggers another older page load.
    fake.flushAnimationFrames();
    fake.setMetrics({ scrollTop: 60 });
    controller.handleScroll({
      hasMoreHistory: true,
      loadingOlder: false,
      hasAnchoredTurn: false,
    });
    expect(loadOlderCount).toBe(2);
  });

  test("saves and restores per-thread scroll anchors across thread switches, including deferred clamped restore", () => {
    const fake = createFakeTimelineViewportPort({
      clientHeight: 500,
      scrollHeight: 3000,
    });
    const memory = new ThreadViewMemory();
    const heightCache = new TimelineRowHeightCache();

    // Pre-seed thread-b with a deep reading offset that will initially clamp before virtualizer finishes measuring.
    memory.saveScroll("thread-b", { pinnedToBottom: false, scrollTop: 1800 });

    const controller = new TimelineViewportController({
      port: fake.port,
      memory,
      heightCache,
      initialThreadId: "thread-a",
    });

    // Thread A mounts pinned to bottom, then user scrolls to 640.
    controller.syncLayout({
      threadId: "thread-a",
      frozenRowKeys: ["a-1:user", "a-1:assistant"],
      totalSize: 3000,
      rowCount: 2,
      tailSignature: "a-1:assistant:10:completed",
    });
    fake.flushAnimationFrames();
    fake.setMetrics({ scrollTop: 640 });
    controller.handleScroll({
      hasMoreHistory: false,
      loadingOlder: false,
      hasAnchoredTurn: false,
    });
    expect(memory.getScroll("thread-a")).toEqual({
      pinnedToBottom: false,
      scrollTop: 640,
    });

    // Switch to Thread B while its initial estimated height is only 1200 (max scrollTop = 700 < 1800).
    fake.setMetrics({ scrollHeight: 1200, scrollTop: 0 });
    controller.syncLayout({
      threadId: "thread-b",
      frozenRowKeys: ["b-1:user", "b-1:assistant"],
      totalSize: 1200,
      rowCount: 2,
      tailSignature: "b-1:assistant:10:completed",
    });
    expect(controller.getPinnedToBottom()).toBe(false);
    expect(fake.scrollTop).toBe(700);
    // Clamped initial restore must NOT overwrite saved 1800 offset in ThreadViewMemory.
    expect(memory.getScroll("thread-b")).toEqual({
      pinnedToBottom: false,
      scrollTop: 1800,
    });

    // Once measured virtualizer height grows to 2600, deferred restore snaps cleanly to 1800.
    fake.setMetrics({ scrollHeight: 2600 });
    controller.syncLayout({
      threadId: "thread-b",
      frozenRowKeys: ["b-1:user", "b-1:assistant"],
      totalSize: 2600,
      rowCount: 2,
      tailSignature: "b-1:assistant:10:completed",
    });
    expect(fake.scrollTop).toBe(1800);

    // Switching back to Thread A restores 640 immediately.
    fake.setMetrics({ scrollHeight: 3000 });
    controller.syncLayout({
      threadId: "thread-a",
      frozenRowKeys: ["a-1:user", "a-1:assistant"],
      totalSize: 3000,
      rowCount: 2,
      tailSignature: "a-1:assistant:10:completed",
    });
    expect(fake.scrollTop).toBe(640);
    expect(controller.getPinnedToBottom()).toBe(false);
  });

  test("navigates anchored turns across frozen virtualizer and live tail, auto-clears highlight, and clears on manual scroll", () => {
    const fake = createFakeTimelineViewportPort({
      clientHeight: 500,
      scrollHeight: 2400,
    });
    const memory = new ThreadViewMemory();
    const heightCache = new TimelineRowHeightCache();
    let clearCount = 0;

    const controller = new TimelineViewportController({
      port: fake.port,
      memory,
      heightCache,
      initialThreadId: "thread-anchor",
      anchorHighlightClearMs: ANCHOR_HIGHLIGHT_CLEAR_MS,
      onClearAnchoredTurn: () => {
        clearCount += 1;
      },
    });

    const rows = buildTimelineRows([
      makeTurn("t-1", "First prompt", "First answer", "completed"),
      makeTurn("t-2", "Live prompt", "Streaming answer", "running"),
    ]);
    const { frozenRows } = partitionTimelineRows(rows);
    expect(frozenRows).toHaveLength(1);

    controller.syncLayout({
      threadId: "thread-anchor",
      frozenRowKeys: frozenRows.map((row) => row.key),
      totalSize: 1200,
      rowCount: rows.length,
      tailSignature: "t-2:16:running",
    });

    // Anchor jump to frozen turn row (index 0) routes through frozen virtualizer.
    controller.syncAnchoredTurn({
      anchoredTurnId: "t-1",
      anchorNonce: 1,
      rows,
      frozenCount: frozenRows.length,
    });
    expect(fake.frozenScrollCalls).toEqual([{ index: 0, align: "center" }]);
    expect(fake.liveTailScrollCalls).toHaveLength(0);
    expect(controller.getPinnedToBottom()).toBe(false);
    expect(fake.pendingTimerCount).toBe(1);

    // Duplicate sync with same (anchoredTurnId, anchorNonce) is ignored.
    controller.syncAnchoredTurn({
      anchoredTurnId: "t-1",
      anchorNonce: 1,
      rows,
      frozenCount: frozenRows.length,
    });
    expect(fake.frozenScrollCalls).toHaveLength(1);

    // Auto-clear timer invokes onClearAnchoredTurn.
    fake.flushTimers();
    expect(clearCount).toBe(1);

    // Anchor jump to live-tail turn routes through live-tail DOM navigation.
    controller.syncAnchoredTurn({
      anchoredTurnId: "t-2",
      anchorNonce: 2,
      rows,
      frozenCount: frozenRows.length,
    });
    expect(fake.liveTailScrollCalls).toEqual([
      { rowKey: "t-2", block: "center" },
    ]);
    expect(fake.pendingTimerCount).toBe(1);

    // Manual user scroll clears anchored highlight immediately and cancels timer.
    fake.flushAnimationFrames();
    fake.setMetrics({ scrollTop: 300 });
    controller.handleScroll({
      hasMoreHistory: false,
      loadingOlder: false,
      hasAnchoredTurn: true,
    });
    expect(clearCount).toBe(2);
    expect(fake.pendingTimerCount).toBe(0);
  });

  test("jumps to search matches across frozen/live tail, waits 2 frames after disclosure expansion, and syncs highlights", () => {
    const fake = createFakeTimelineViewportPort({
      clientHeight: 500,
      scrollHeight: 2400,
    });
    const memory = new ThreadViewMemory();
    const heightCache = new TimelineRowHeightCache();
    let highlightSyncCount = 0;

    // Seed a deferred restore so we verify search jump cancels it.
    memory.saveScroll("thread-search", {
      pinnedToBottom: false,
      scrollTop: 2200,
    });

    const controller = new TimelineViewportController({
      port: fake.port,
      memory,
      heightCache,
      initialThreadId: "thread-search",
      onSyncSearchHighlights: () => {
        highlightSyncCount += 1;
      },
    });

    const rows = buildTimelineRows([
      makeTurn("t-1", "Inspect foo", "Answer with foo", "completed"),
      makeTurn("t-2", "Stream foo", "Live foo output", "running"),
    ]);
    const { frozenRows } = partitionTimelineRows(rows);
    const matches = findTimelineMatches(rows, "foo");

    fake.setMetrics({ scrollHeight: 1000 });
    controller.syncLayout({
      threadId: "thread-search",
      frozenRowKeys: frozenRows.map((row) => row.key),
      totalSize: 1000,
      rowCount: rows.length,
      tailSignature: "t-2:assistant:15:running",
    });

    // Jump to a frozen match carrying expandKeys -> expands disclosures and waits 2 frames before target centering.
    const frozenMatch = matches[1];
    const liveMatch = matches[3];
    if (!frozenMatch || !liveMatch) {
      throw new Error("expected frozen and live search matches");
    }
    const collapsedFrozenMatch = {
      ...frozenMatch,
      expandKeys: ["t-1:work-fold", "t-1:group:tool-1"],
    };
    controller.jumpToSearchMatch({
      match: collapsedFrozenMatch,
      frozenCount: frozenRows.length,
    });
    expect(memory.isDisclosureExpanded("thread-search", "t-1:work-fold")).toBe(
      true,
    );
    expect(
      memory.isDisclosureExpanded("thread-search", "t-1:group:tool-1"),
    ).toBe(true);
    expect(fake.frozenScrollCalls).toEqual([{ index: 0, align: "center" }]);
    expect(fake.searchTargetCalls).toHaveLength(0);

    // Frame 1 schedules Frame 2 because disclosures changed.
    fake.flushAnimationFrames();
    expect(fake.searchTargetCalls).toHaveLength(0);
    expect(highlightSyncCount).toBe(0);

    // Frame 2 centers the exact target element and syncs Markdown highlights.
    fake.flushAnimationFrames();
    expect(fake.searchTargetCalls).toEqual([
      { rowKey: "t-1", targetId: "text-t-1" },
    ]);
    expect(highlightSyncCount).toBe(1);

    // Deferred restore was cancelled by jumpToSearchMatch so subsequent height growth does not snap to 2200.
    const topAfterJump = fake.scrollTop;
    fake.setMetrics({ scrollHeight: 3000 });
    controller.syncLayout({
      threadId: "thread-search",
      frozenRowKeys: frozenRows.map((row) => row.key),
      totalSize: 3000,
      rowCount: rows.length,
      tailSignature: "t-2:15:running",
    });
    expect(fake.scrollTop).toBe(topAfterJump);

    // Jump to a live-tail match with no collapsed disclosures -> waits only 1 frame.
    controller.jumpToSearchMatch({
      match: liveMatch,
      frozenCount: frozenRows.length,
    });
    expect(fake.liveTailScrollCalls).toEqual([
      { rowKey: "t-2", block: "center" },
    ]);
    fake.flushAnimationFrames();
    expect(fake.searchTargetCalls).toHaveLength(2);
    expect(fake.searchTargetCalls[1]).toEqual({
      rowKey: "t-2",
      targetId: "text-t-2",
    });
    expect(highlightSyncCount).toBe(2);
  });

  test("invalidates row height cache and remeasures frozen rows when viewport width changes", () => {
    const fake = createFakeTimelineViewportPort();
    const memory = new ThreadViewMemory();
    const heightCache = new TimelineRowHeightCache();
    heightCache.set("t-1:assistant", 240);

    const controller = new TimelineViewportController({
      port: fake.port,
      memory,
      heightCache,
      initialThreadId: "thread-resize",
    });

    // First width observation initializes baseline without invalidating cache.
    controller.handleViewportResize(720);
    expect(heightCache.size).toBe(1);
    expect(fake.remeasureCalls).toBe(0);

    // Same rounded width does not invalidate.
    controller.handleViewportResize(720.2);
    expect(heightCache.size).toBe(1);
    expect(fake.remeasureCalls).toBe(0);

    // Width change clears cached measurements and remeasures virtualizer.
    controller.handleViewportResize(960);
    expect(heightCache.size).toBe(0);
    expect(fake.remeasureCalls).toBe(1);
  });

  test("ignores synchronous re-entrant scroll callbacks during programmatic scroll assignments", () => {
    let controller!: TimelineViewportController;
    const fake = createFakeTimelineViewportPort({
      clientHeight: 500,
      scrollHeight: 2000,
      onSyncScroll: () => {
        controller.handleScroll({
          hasMoreHistory: true,
          loadingOlder: false,
          hasAnchoredTurn: false,
        });
      },
    });
    const memory = new ThreadViewMemory();
    const heightCache = new TimelineRowHeightCache();
    let autoloadCalls = 0;

    controller = new TimelineViewportController({
      port: fake.port,
      memory,
      heightCache,
      initialThreadId: "thread-sync",
      onLoadOlderHistory: () => {
        autoloadCalls += 1;
      },
    });

    controller.syncLayout({
      threadId: "thread-sync",
      frozenRowKeys: ["t-1:user", "t-1:assistant"],
      totalSize: 2000,
      rowCount: 2,
      tailSignature: "t-1:assistant:10:completed",
    });

    expect(controller.getPinnedToBottom()).toBe(true);
    expect(fake.scrollTop).toBe(1500);
    expect(autoloadCalls).toBe(0);
  });

  test("builds active Markdown highlight target with source context and total match count for DOM alignment", () => {
    const rows = buildTimelineRows([
      makeTurn("t-1", "Check links", "See [foo](https://foo.com) and **foo**"),
    ]);
    const matches = findTimelineMatches(rows, "foo");
    expect(matches).toHaveLength(3);

    const target = buildActiveMarkdownFindTarget(rows, matches, 2);
    expect(target).toEqual({
      rowKey: "t-1",
      targetId: "text-t-1",
      occurrenceInTarget: 2,
      totalSourceMatchesInTarget: 3,
      sourceContext: {
        text: "See [foo](https://foo.com) and **foo**",
        start: 33,
        end: 36,
      },
    });
  });

  test("cancelPendingWork clears expectedProgrammaticTop so subsequent user scrolls are not ignored", () => {
    const fake = createFakeTimelineViewportPort({
      clientHeight: 500,
      scrollHeight: 2000,
      scrollTop: 0,
    });
    const memory = new ThreadViewMemory();
    const controller = new TimelineViewportController({
      port: fake.port,
      memory,
      heightCache: new TimelineRowHeightCache(),
      initialThreadId: "thread-cancel",
    });

    // Programmatically restore a saved non-bottom offset (400), which arms expectedProgrammaticTop = 400.
    memory.saveScroll("thread-cancel", {
      pinnedToBottom: false,
      scrollTop: 400,
    });
    controller.syncLayout({
      threadId: "thread-cancel",
      frozenRowKeys: ["t-1:user"],
      totalSize: 2000,
      rowCount: 1,
      tailSignature: "t-1:user:5",
    });
    expect(fake.scrollTop).toBe(400);

    // Simulate React StrictMode effect cleanup cancelling pending frames before RAF clears expectedProgrammaticTop.
    controller.cancelPendingWork();

    // User scrolls to 401 (within programmatic tolerance of 400); must be processed, not swallowed as echo.
    fake.setMetrics({ scrollTop: 401 });
    controller.handleScroll({
      hasMoreHistory: false,
      loadingOlder: false,
      hasAnchoredTurn: false,
    });
    expect(memory.getScroll("thread-cancel")?.scrollTop).toBe(401);
  });

  test("runManualNavigationScroll keeps short viewports pinned and suppresses autoload/re-pinning across smooth jumps", () => {
    // 1) Short non-scrollable viewport stays pinned to bottom so scroll-to-bottom CTA does not appear.
    const shortFake = createFakeTimelineViewportPort({
      clientHeight: 600,
      scrollHeight: 420,
      scrollTop: 0,
    });
    const shortController = new TimelineViewportController({
      port: shortFake.port,
      memory: new ThreadViewMemory(),
      heightCache: new TimelineRowHeightCache(),
      initialThreadId: "thread-short",
    });
    let shortJumpCalls = 0;
    shortController.runManualNavigationScroll(() => {
      shortJumpCalls += 1;
    }, true);
    expect(shortJumpCalls).toBe(0);
    expect(shortController.getPinnedToBottom()).toBe(true);

    // 2) Tall scrollable viewport suppresses top autoload & downward re-pinning until smooth jump settles.
    const tallFake = createFakeTimelineViewportPort({
      clientHeight: 500,
      scrollHeight: 4500,
      scrollTop: 4000,
    });
    let autoloadCalls = 0;
    const tallController = new TimelineViewportController({
      port: tallFake.port,
      memory: new ThreadViewMemory(),
      heightCache: new TimelineRowHeightCache(),
      initialThreadId: "thread-tall",
      onLoadOlderHistory: () => {
        autoloadCalls += 1;
      },
    });
    tallController.syncLayout({
      threadId: "thread-tall",
      frozenRowKeys: ["t-1:user", "t-2:user"],
      totalSize: 4500,
      rowCount: 2,
      tailSignature: "t-2:user:10",
    });
    tallFake.flushAnimationFrames();

    tallController.runManualNavigationScroll(() => {}, true);
    tallFake.flushAnimationFrames();
    expect(tallController.getPinnedToBottom()).toBe(false);

    // Mid-scroll near top must not trigger older-history autoload.
    tallFake.setMetrics({ scrollTop: 40 });
    tallController.handleScroll({
      hasMoreHistory: true,
      loadingOlder: false,
      hasAnchoredTurn: false,
    });
    expect(autoloadCalls).toBe(0);
    expect(tallController.getPinnedToBottom()).toBe(false);

    // Once scrollend completes the jump, deliberate scrolling near top resumes autoload.
    tallController.completeManualNavigationScroll();
    tallFake.setMetrics({ scrollTop: 30 });
    tallController.handleScroll({
      hasMoreHistory: true,
      loadingOlder: false,
      hasAnchoredTurn: false,
    });
    expect(autoloadCalls).toBe(1);
  });
});
