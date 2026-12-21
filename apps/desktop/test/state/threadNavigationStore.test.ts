/**
 * Unit tests for `useThreadNavigationStore`:
 * single-call `openSearchHit` atomic coordination (dialog close, Settings exit, thread selection,
 * projection turn anchoring, and primed search), `syncStageThread` no-clobber semantics,
 * and `setSearchOpen` / `toggleSearch` focus nonce behavior.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { resetTestTransports } from "#test/support/transportHarness";
import { threadProjectionStore } from "@/agent/projection";
import {
  useDialogStore,
  useNavigationStore,
  useThreadNavigationStore,
} from "@/state";

afterEach(() => {
  resetTestTransports();
  useNavigationStore.setState({
    activeView: "home",
    activeWorkspaceId: null,
    activeThreadId: null,
  });
  useDialogStore.getState().reset();
  useThreadNavigationStore.getState().reset();
});

describe("useThreadNavigationStore", () => {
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
      useDialogStore.getState().setSearchDialogOpen(true);

      useThreadNavigationStore.getState().openSearchHit({
        threadId: "thread-9",
        workspaceId: "ws-2",
        turnId: "turn-42",
        query: "  OAuth token  ",
        matchKind: "assistant",
      });

      expect(useDialogStore.getState().searchDialogOpen).toBe(false);
      expect(useNavigationStore.getState().activeView).toBe("home");
      expect(useNavigationStore.getState().activeWorkspaceId).toBe("ws-2");
      expect(useNavigationStore.getState().activeThreadId).toBe("thread-9");

      const navState = useThreadNavigationStore.getState();
      expect(navState.subscribedThreadId).toBe("thread-9");
      expect(navState.searchOpen).toBe(true);
      expect(navState.primedSearch).toMatchObject({
        query: "OAuth token",
        turnId: "turn-42",
        matchKind: "assistant",
      });
      const firstNonce = navState.primedSearch?.nonce ?? 0;
      expect(firstNonce).toBeGreaterThan(0);
      expect(activateCalls).toEqual([
        { threadId: "thread-9", anchorTurnId: "turn-42" },
      ]);

      // Subsequent stage sync for the same thread must NOT clobber primed search or re-activate projection.
      useThreadNavigationStore.getState().syncStageThread("thread-9");
      expect(useThreadNavigationStore.getState().searchOpen).toBe(true);
      expect(useThreadNavigationStore.getState().primedSearch?.nonce).toBe(
        firstNonce,
      );
      expect(activateCalls).toHaveLength(1);

      // Switching to a different thread clears primed search and activates the new thread cleanly.
      useThreadNavigationStore.getState().syncStageThread("thread-10");
      expect(useThreadNavigationStore.getState().subscribedThreadId).toBe(
        "thread-10",
      );
      expect(useThreadNavigationStore.getState().searchOpen).toBe(false);
      expect(useThreadNavigationStore.getState().primedSearch).toBeNull();
      expect(activateCalls).toEqual([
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
      useThreadNavigationStore.getState().openSearchHit({
        threadId: "thread-title",
        workspaceId: "ws-1",
        turnId: null,
        query: "Architecture",
      });

      const navState = useThreadNavigationStore.getState();
      expect(navState.subscribedThreadId).toBe("thread-title");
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
      useThreadNavigationStore.getState().openSearchHit({
        threadId: "thread-9",
        workspaceId: "ws-2",
        turnId: "turn-42",
        query: "OAuth",
      });
      expect(useThreadNavigationStore.getState().primedSearch).not.toBeNull();

      useThreadNavigationStore.getState().setSearchOpen(false);
      expect(useThreadNavigationStore.getState().searchOpen).toBe(false);
      expect(useThreadNavigationStore.getState().primedSearch).toBeNull();
    } finally {
      activateSpy.mockRestore();
    }
  });

  test("preserves active openSearchHit across transient syncStageThread(null) while tearing down on forceClear", () => {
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
      useThreadNavigationStore.getState().openSearchHit({
        threadId: "thread-new",
        workspaceId: "ws-1",
        turnId: "turn-7",
        query: "needle",
      });

      // Transient null while React Query resolves the newly selected thread must NOT clobber primedSearch.
      useThreadNavigationStore.getState().syncStageThread(null);
      expect(useThreadNavigationStore.getState().subscribedThreadId).toBe(
        "thread-new",
      );
      expect(useThreadNavigationStore.getState().searchOpen).toBe(true);
      expect(useThreadNavigationStore.getState().primedSearch?.turnId).toBe(
        "turn-7",
      );
      expect(activateCalls).toHaveLength(1);

      // Explicit forceClear (e.g., entering Settings or Onboarding) unsubscribes and resets cleanly.
      useThreadNavigationStore
        .getState()
        .syncStageThread(null, { forceClear: true });
      expect(useThreadNavigationStore.getState().subscribedThreadId).toBeNull();
      expect(useThreadNavigationStore.getState().searchOpen).toBe(false);
      expect(useThreadNavigationStore.getState().primedSearch).toBeNull();
      expect(activateCalls).toEqual([
        { threadId: "thread-new", anchorTurnId: "turn-7" },
        { threadId: null, anchorTurnId: undefined },
      ]);
    } finally {
      activateSpy.mockRestore();
    }
  });

  test("setSearchOpen and toggleSearch bump searchFocusNonce only when opening", () => {
    expect(useThreadNavigationStore.getState().searchOpen).toBe(false);
    expect(useThreadNavigationStore.getState().searchFocusNonce).toBe(0);

    useThreadNavigationStore.getState().toggleSearch();
    expect(useThreadNavigationStore.getState().searchOpen).toBe(true);
    expect(useThreadNavigationStore.getState().searchFocusNonce).toBe(1);

    useThreadNavigationStore.getState().setSearchOpen(true);
    expect(useThreadNavigationStore.getState().searchFocusNonce).toBe(2);

    useThreadNavigationStore.getState().toggleSearch();
    expect(useThreadNavigationStore.getState().searchOpen).toBe(false);
    expect(useThreadNavigationStore.getState().searchFocusNonce).toBe(2);
  });
});
