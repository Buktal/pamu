/**
 * Unit tests for unified `SessionStage` on `useNavigationStore`:
 * atomic `openSearchHit` / `openThreadAtTurn` / `selectThread` / `startNewThread` transitions,
 * Settings <-> Home projection pause/resume, and `setSearchOpen` / `toggleSearch` focus nonce behavior.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { resetTestTransports } from "#test/support/transportHarness";
import { threadProjectionStore } from "@/agent/projection";
import { useDialogStore, useNavigationStore } from "@/state";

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
});
