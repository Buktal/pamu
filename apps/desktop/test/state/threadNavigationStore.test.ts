/**
 * Unit tests for unified `SessionStage` on `useNavigationStore`:
 * atomic `openSearchHit` / `openThreadAtTurn` / `selectThread` / `startNewThread` transitions,
 * Settings <-> Home projection pause/resume, and `setSearchOpen` / `toggleSearch` focus nonce behavior.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { resetTestTransports } from "#test/support/transportHarness";
import { threadProjectionStore } from "@/agent/projection";
import { useDialogStore, useNavigationStore } from "@/state";
import { MAX_THREAD_HISTORY_ENTRIES } from "@/state/navigationStore";

afterEach(() => {
  resetTestTransports();
  useNavigationStore.setState(useNavigationStore.getInitialState(), true);
  useDialogStore.setState(useDialogStore.getInitialState(), true);
});

describe("SessionStage on useNavigationStore", () => {
  test("openSearchHit atomically closes search dialog, exits Settings, primes search, and activates projection with anchorTurnId", () => {
    const activateCalls: Array<{
      threadId: string | null;
      anchorTurnId?: string | null;
    }> = [];
    const activateSpy = spyOn(
      threadProjectionStore.getState(),
      "activateThread",
    ).mockImplementation(async (threadId, options) => {
      activateCalls.push({ threadId, anchorTurnId: options?.anchorTurnId });
    });

    try {
      useNavigationStore.getState().setActiveView("settings");
      useDialogStore.getState().setCommandPaletteOpen(true);

      useNavigationStore.getState().openSearchHit({
        threadId: "thread-9",
        workspaceId: "ws-2",
        turnId: "turn-42",
        query: "  OAuth token  ",
        matchKind: "assistant",
      });

      const navState = useNavigationStore.getState();
      expect(useDialogStore.getState().commandPaletteOpen).toBe(false);
      expect(navState.activeView).toBe("home");
      expect(navState.activeWorkspaceId).toBe("ws-2");
      expect(navState.activeThreadId).toBe("thread-9");
      expect(navState.searchOpen).toBe(true);
      expect(navState.primedSearch).toMatchObject({
        query: "OAuth token",
        turnId: "turn-42",
        matchKind: "assistant",
      });
      const firstNonce = navState.primedSearch?.nonce ?? 0;
      expect(firstNonce).toBeGreaterThan(0);
      expect(activateCalls).toEqual([
        { threadId: null, anchorTurnId: undefined },
        { threadId: "thread-9", anchorTurnId: "turn-42" },
      ]);

      // Selecting the already-active thread is a no-op and preserves primed search.
      useNavigationStore.getState().selectThread("thread-9");
      expect(useNavigationStore.getState().searchOpen).toBe(true);
      expect(useNavigationStore.getState().primedSearch?.nonce).toBe(
        firstNonce,
      );
      expect(activateCalls).toHaveLength(2);

      // Switching to a different thread clears primed search and activates the new thread cleanly.
      useNavigationStore.getState().selectThread("thread-10");
      expect(useNavigationStore.getState().activeThreadId).toBe("thread-10");
      expect(useNavigationStore.getState().searchOpen).toBe(false);
      expect(useNavigationStore.getState().primedSearch).toBeNull();
      expect(activateCalls).toEqual([
        { threadId: null, anchorTurnId: undefined },
        { threadId: "thread-9", anchorTurnId: "turn-42" },
        { threadId: "thread-10", anchorTurnId: undefined },
      ]);
    } finally {
      activateSpy.mockRestore();
    }
  });

  test("openSearchHit for title hits clears primed search and activates thread without an anchorTurnId", () => {
    const activateCalls: Array<{
      threadId: string | null;
      anchorTurnId?: string | null;
    }> = [];
    const activateSpy = spyOn(
      threadProjectionStore.getState(),
      "activateThread",
    ).mockImplementation(async (threadId, options) => {
      activateCalls.push({ threadId, anchorTurnId: options?.anchorTurnId });
    });

    try {
      useNavigationStore.getState().openSearchHit({
        threadId: "thread-title",
        workspaceId: "ws-1",
        turnId: null,
        query: "Architecture",
      });

      const navState = useNavigationStore.getState();
      expect(navState.activeThreadId).toBe("thread-title");
      expect(navState.searchOpen).toBe(false);
      expect(navState.primedSearch).toBeNull();
      expect(activateCalls).toEqual([
        { threadId: "thread-title", anchorTurnId: undefined },
      ]);
    } finally {
      activateSpy.mockRestore();
    }
  });

  test("setSearchOpen(false) clears stale primedSearch so reopening Mod+F does not resurrect old jumps", () => {
    const activateSpy = spyOn(
      threadProjectionStore.getState(),
      "activateThread",
    ).mockImplementation(async () => {});

    try {
      useNavigationStore.getState().openSearchHit({
        threadId: "thread-9",
        workspaceId: "ws-2",
        turnId: "turn-42",
        query: "OAuth",
      });
      expect(useNavigationStore.getState().primedSearch).not.toBeNull();

      useNavigationStore.getState().setSearchOpen(false);
      expect(useNavigationStore.getState().searchOpen).toBe(false);
      expect(useNavigationStore.getState().primedSearch).toBeNull();
    } finally {
      activateSpy.mockRestore();
    }
  });

  test("entering Settings pauses live thread projection while preserving activeThreadId, and returning to Home resumes it", () => {
    const activateCalls: Array<{
      threadId: string | null;
      anchorTurnId?: string | null;
    }> = [];
    const activateSpy = spyOn(
      threadProjectionStore.getState(),
      "activateThread",
    ).mockImplementation(async (threadId, options) => {
      activateCalls.push({ threadId, anchorTurnId: options?.anchorTurnId });
    });

    try {
      useNavigationStore.getState().openSearchHit({
        threadId: "thread-new",
        workspaceId: "ws-1",
        turnId: "turn-7",
        query: "needle",
      });

      // Entering Settings tears down the live projection and clears in-thread search while keeping activeThreadId.
      useNavigationStore.getState().setActiveView("settings");
      expect(useNavigationStore.getState().activeView).toBe("settings");
      expect(useNavigationStore.getState().activeThreadId).toBe("thread-new");
      expect(useNavigationStore.getState().searchOpen).toBe(false);
      expect(useNavigationStore.getState().primedSearch).toBeNull();

      // Returning to Home resumes the preserved active thread cleanly.
      useNavigationStore.getState().setActiveView("home");
      expect(useNavigationStore.getState().activeView).toBe("home");
      expect(useNavigationStore.getState().activeThreadId).toBe("thread-new");

      // Starting a new thread clears activeThreadId and tears down the projection stream.
      useNavigationStore.getState().startNewThread();
      expect(useNavigationStore.getState().activeThreadId).toBeNull();

      expect(activateCalls).toEqual([
        { threadId: "thread-new", anchorTurnId: "turn-7" },
        { threadId: null, anchorTurnId: undefined },
        { threadId: "thread-new", anchorTurnId: undefined },
        { threadId: null, anchorTurnId: undefined },
      ]);
    } finally {
      activateSpy.mockRestore();
    }
  });

  test("setSearchOpen and toggleSearch bump searchFocusNonce only when opening", () => {
    expect(useNavigationStore.getState().searchOpen).toBe(false);
    expect(useNavigationStore.getState().searchFocusNonce).toBe(0);

    useNavigationStore.getState().toggleSearch();
    expect(useNavigationStore.getState().searchOpen).toBe(true);
    expect(useNavigationStore.getState().searchFocusNonce).toBe(1);

    useNavigationStore.getState().setSearchOpen(true);
    expect(useNavigationStore.getState().searchFocusNonce).toBe(2);

    useNavigationStore.getState().toggleSearch();
    expect(useNavigationStore.getState().searchOpen).toBe(false);
    expect(useNavigationStore.getState().searchFocusNonce).toBe(2);
  });

  test("tracks recent-thread history across thread openers, supports back/forward, skips deleted/archived threads, and enforces upper bound", () => {
    const activateSpy = spyOn(
      threadProjectionStore.getState(),
      "activateThread",
    ).mockImplementation(async () => {});

    try {
      const nav = useNavigationStore.getState();
      nav.selectThread("t-1", "ws-1");
      nav.openSearchHit({
        threadId: "t-2",
        workspaceId: "ws-2",
        turnId: null,
        query: "alpha",
      });
      nav.openThreadAtTurn({ threadId: "t-3", workspaceId: "ws-3" });
      nav.openThreadTrace("t-4", "ws-4");

      expect(useNavigationStore.getState().threadHistory).toEqual([
        "t-1",
        "t-2",
        "t-3",
        "t-4",
      ]);
      expect(useNavigationStore.getState().threadHistoryIndex).toBe(3);

      // Stepping back skips deleted (t-3) and archived (t-2) threads to reach t-1.
      const availableThreads = [
        { id: "t-1", workspaceId: "ws-1", archivedAt: null },
        { id: "t-2", workspaceId: "ws-2", archivedAt: 1000 },
        { id: "t-4", workspaceId: "ws-4", archivedAt: null },
      ];
      expect(
        useNavigationStore.getState().navigateThreadBack({ availableThreads }),
      ).toBe("t-1");
      expect(useNavigationStore.getState().activeThreadId).toBe("t-1");
      expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-1");
      expect(useNavigationStore.getState().threadHistoryIndex).toBe(0);

      // At the beginning of history, navigateThreadBack returns null cleanly.
      expect(
        useNavigationStore.getState().navigateThreadBack({ availableThreads }),
      ).toBeNull();

      // Stepping forward skips archived/deleted threads and returns to t-4.
      expect(
        useNavigationStore
          .getState()
          .navigateThreadForward({ availableThreads }),
      ).toBe("t-4");
      expect(useNavigationStore.getState().activeThreadId).toBe("t-4");
      expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-4");

      // Navigating to a new thread after stepping back truncates forward history.
      expect(useNavigationStore.getState().navigateThreadBack()).toBe("t-3");
      useNavigationStore.getState().selectThread("t-5", "ws-5");
      expect(useNavigationStore.getState().threadHistory).toEqual([
        "t-1",
        "t-2",
        "t-3",
        "t-5",
      ]);
      expect(useNavigationStore.getState().navigateThreadForward()).toBeNull();

      // History enforces MAX_THREAD_HISTORY_ENTRIES bound.
      useNavigationStore.setState(useNavigationStore.getInitialState(), true);
      for (let i = 1; i <= MAX_THREAD_HISTORY_ENTRIES + 10; i += 1) {
        useNavigationStore.getState().selectThread(`thread-${i}`, "ws-1");
      }
      const bounded = useNavigationStore.getState();
      expect(bounded.threadHistory).toHaveLength(MAX_THREAD_HISTORY_ENTRIES);
      expect(bounded.threadHistory[0]).toBe("thread-11");
      expect(bounded.threadHistory[MAX_THREAD_HISTORY_ENTRIES - 1]).toBe(
        `thread-${MAX_THREAD_HISTORY_ENTRIES + 10}`,
      );
      expect(bounded.threadHistoryIndex).toBe(MAX_THREAD_HISTORY_ENTRIES - 1);
    } finally {
      activateSpy.mockRestore();
    }
  });
});
