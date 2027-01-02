/**
 * Verifies bounded per-thread send-error eviction, 64-thread LRU pure in-memory drafts,
 * 256 KiB UTF-8 truncation boundaries, provider execution defaults persistence,
 * and persisted right sibling side-pane layout state across `@/state` domain stores.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { DesktopSettings } from "@pamu/contracts";
import { installFakeTauriBridge } from "#test/support/fakeTauriBridge";
import {
  startShellLifecycleForTests,
  stopShellLifecycleForTests,
} from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { getDesktopSettings } from "@/agent/shell";
import { clearThreadUiState } from "@/features/threads";
import { useQuestionDraftStore } from "@/features/threads/interactions/questionDraftStore";
import { MAX_CACHED_THREADS } from "@/lib/utils";
import {
  appToast,
  clampSidePaneSize,
  DEFAULT_SIDE_PANE_SIZE,
  DRAFT_PERSIST_DEBOUNCE_MS,
  MAX_PENDING_COMPOSER_INSERTS,
  MAX_SIDE_PANE_SIZE,
  MAX_THREAD_DRAFT_BYTES,
  MAX_THREAD_DRAFTS,
  MIN_SIDE_PANE_SIZE,
  truncateDraftToUtf8ByteLimit,
  useDraftStore,
  useLayoutStore,
  useLifecycleStore,
  useNavigationStore,
  useSelectionQuoteStore,
  useSettingsStore,
  utf8ByteLength,
} from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

// Resets ephemeral thread state on the singleton draftStore and navigationStore between tests.
function resetEphemeralStores(): void {
  const state = useDraftStore.getState();
  const threadIds = new Set([
    ...Object.keys(state.threadDrafts),
    ...Object.keys(state.threadDraftTruncated),
    ...Object.keys(state.threadSendErrors),
  ]);
  for (const id of threadIds) {
    useDraftStore.getState().clearThreadEphemeralState(id);
  }
  useNavigationStore.getState().selectThread(null);
}

afterEach(() => {
  resetTestTransports();
  resetEphemeralStores();
  appToast.dismissAll();
  useSettingsStore.setState({ settings: DEFAULT_DESKTOP_SETTINGS });
});

describe("draftStore threadSendErrors bound", () => {
  test("caps threadSendErrors at 20 and evicts oldest non-active thread on the 21st entry", () => {
    useNavigationStore.getState().selectThread("t-1");
    for (let i = 1; i <= MAX_CACHED_THREADS; i += 1) {
      useDraftStore.getState().setThreadSendError(`t-${i}`, `error-${i}`);
    }
    expect(Object.keys(useDraftStore.getState().threadSendErrors)).toHaveLength(
      MAX_CACHED_THREADS,
    );

    // 21st thread evicts t-2 while preserving the active thread t-1.
    useDraftStore
      .getState()
      .setThreadSendError(`t-${MAX_CACHED_THREADS + 1}`, "error-21");
    const errors = useDraftStore.getState().threadSendErrors;
    expect(Object.keys(errors)).toHaveLength(MAX_CACHED_THREADS);
    expect(errors["t-1"]).toBe("error-1");
    expect(errors["t-2"]).toBeUndefined();
    expect(errors[`t-${MAX_CACHED_THREADS + 1}`]).toBe("error-21");
  });
});

describe("draftStore bounded in-memory drafts (64 LRU / 256 KiB)", () => {
  test("preserves separate drafts across thread switches and keeps all 64 drafts at cap", () => {
    for (let i = 1; i <= MAX_THREAD_DRAFTS; i += 1) {
      useNavigationStore.getState().selectThread(`draft-${i}`);
      useDraftStore.getState().setThreadDraft(`draft-${i}`, `unsent-${i}`);
    }
    // Switching back to an earlier thread preserves its unsent draft.
    useNavigationStore.getState().selectThread("draft-1");
    const state = useDraftStore.getState();
    expect(Object.keys(state.threadDrafts)).toHaveLength(MAX_THREAD_DRAFTS);
    expect(state.threadDraftOrder).toHaveLength(MAX_THREAD_DRAFTS);
    expect(state.threadDrafts["draft-1"]).toBe("unsent-1");
    expect(state.threadDrafts[`draft-${MAX_THREAD_DRAFTS}`]).toBe(
      `unsent-${MAX_THREAD_DRAFTS}`,
    );
  });

  test("evicts least-recently-used draft on 65th thread while honoring LRU refresh", () => {
    for (let i = 1; i <= MAX_THREAD_DRAFTS; i += 1) {
      useDraftStore.getState().setThreadDraft(`lru-${i}`, `body-${i}`);
    }
    // Touch lru-1 so lru-2 becomes the least-recently-used entry.
    useDraftStore.getState().setThreadDraft("lru-1", "body-1-updated");

    useDraftStore
      .getState()
      .setThreadDraft(`lru-${MAX_THREAD_DRAFTS + 1}`, "body-65");

    const state = useDraftStore.getState();
    expect(Object.keys(state.threadDrafts)).toHaveLength(MAX_THREAD_DRAFTS);
    expect(state.threadDrafts["lru-1"]).toBe("body-1-updated");
    expect(state.threadDrafts["lru-2"]).toBeUndefined();
    expect(state.threadDrafts[`lru-${MAX_THREAD_DRAFTS + 1}`]).toBe("body-65");
  });

  test("allows exact 256 KiB UTF-8 draft without truncation and truncates over-cap drafts safely on Unicode boundaries", () => {
    const exactAscii = "a".repeat(MAX_THREAD_DRAFT_BYTES);
    useDraftStore.getState().setThreadDraft("cap-exact", exactAscii);
    expect(
      utf8ByteLength(useDraftStore.getState().threadDrafts["cap-exact"] ?? ""),
    ).toBe(MAX_THREAD_DRAFT_BYTES);
    expect(
      useDraftStore.getState().threadDraftTruncated["cap-exact"],
    ).toBeUndefined();

    // Multi-byte UTF-8: 4-byte emoji near the 256 KiB boundary must never be split into a lone surrogate.
    const prefix = "a".repeat(MAX_THREAD_DRAFT_BYTES - 2);
    const overWithEmoji = `${prefix}🚀tail`;
    const result = truncateDraftToUtf8ByteLimit(overWithEmoji);
    expect(result.truncated).toBe(true);
    expect(result.byteLength).toBe(MAX_THREAD_DRAFT_BYTES - 2);
    expect(result.text).toBe(prefix);

    // Chinese 3-byte UTF-8 characters over 256 KiB truncate cleanly and flag threadDraftTruncated.
    const cjkOver = "中".repeat(Math.floor(MAX_THREAD_DRAFT_BYTES / 3) + 50);
    useDraftStore.getState().setThreadDraft("cap-over", cjkOver);
    const saved = useDraftStore.getState().threadDrafts["cap-over"] ?? "";
    expect(utf8ByteLength(saved)).toBeLessThanOrEqual(MAX_THREAD_DRAFT_BYTES);
    expect(utf8ByteLength(saved)).toBeGreaterThan(MAX_THREAD_DRAFT_BYTES - 3);
    expect(useDraftStore.getState().threadDraftTruncated["cap-over"]).toBe(
      true,
    );

    // Dismissing the warning keeps the truncated draft intact; editing under limit clears it too.
    useDraftStore.getState().dismissThreadDraftTruncated("cap-over");
    expect(
      useDraftStore.getState().threadDraftTruncated["cap-over"],
    ).toBeUndefined();
    expect(useDraftStore.getState().threadDrafts["cap-over"]).toBe(saved);
  });

  test("clears composer draft, truncation flag, send error, and question drafts on send/archive/delete without touching siblings", () => {
    const overDraft = "x".repeat(MAX_THREAD_DRAFT_BYTES + 128);
    useDraftStore.getState().setThreadDraft("t-del", overDraft);
    useDraftStore.getState().setThreadDraft("t-keep", "keep me");
    useDraftStore.getState().setThreadSendError("t-del", "err-del");
    useDraftStore.getState().setThreadSendError("t-keep", "err-keep");
    useQuestionDraftStore.getState().setQuestionDraft("t-del", "req-del", {
      q1: { mode: "choices", optionIds: ["yes"], text: "" },
    });
    useQuestionDraftStore.getState().setQuestionDraft("t-keep", "req-keep", {
      q1: { mode: "choices", optionIds: ["no"], text: "" },
    });

    // Clearing on archive or delete wipes all ephemeral shell and thread UI state for t-del only.
    useDraftStore.getState().clearThreadEphemeralState("t-del");
    clearThreadUiState("t-del");

    const state = useDraftStore.getState();
    expect(state.threadDrafts["t-del"]).toBeUndefined();
    expect(state.threadDraftTruncated["t-del"]).toBeUndefined();
    expect(state.threadSendErrors["t-del"]).toBeUndefined();
    expect(useQuestionDraftStore.getState().drafts["req-del"]).toBeUndefined();

    expect(state.threadDrafts["t-keep"]).toBe("keep me");
    expect(state.threadSendErrors["t-keep"]).toBe("err-keep");
    expect(useQuestionDraftStore.getState().drafts["req-keep"]).toBeDefined();

    // Clearing via empty string (on send success) removes draft and truncation notice immediately.
    useDraftStore.getState().setThreadDraft("t-keep", overDraft);
    expect(useDraftStore.getState().threadDraftTruncated["t-keep"]).toBe(true);
    useDraftStore.getState().setThreadDraft("t-keep", "");
    expect(useDraftStore.getState().threadDrafts["t-keep"]).toBeUndefined();
    expect(
      useDraftStore.getState().threadDraftTruncated["t-keep"],
    ).toBeUndefined();
  });

  test("preserves draft across interrupted/failed sends and truncates 256 KiB + 1 byte cleanly", () => {
    // Interrupted send failure records sendError while keeping the user's draft intact across thread switches.
    useDraftStore.getState().setThreadDraft("t-fail", "unsent retry prompt");
    useDraftStore.getState().setThreadSendError("t-fail", "网络中断，请重试");
    useNavigationStore.getState().selectThread("t-other");
    useNavigationStore.getState().selectThread("t-fail");
    expect(useDraftStore.getState().threadDrafts["t-fail"]).toBe(
      "unsent retry prompt",
    );
    expect(useDraftStore.getState().threadSendErrors["t-fail"]).toBe(
      "网络中断，请重试",
    );

    // Exact 256 KiB + 1 ASCII byte triggers truncation to exact 256 KiB.
    const overByOne = "b".repeat(MAX_THREAD_DRAFT_BYTES + 1);
    useDraftStore.getState().setThreadDraft("cap-plus-1", overByOne);
    expect(
      utf8ByteLength(useDraftStore.getState().threadDrafts["cap-plus-1"] ?? ""),
    ).toBe(MAX_THREAD_DRAFT_BYTES);
    expect(useDraftStore.getState().threadDraftTruncated["cap-plus-1"]).toBe(
      true,
    );
  });

  test("hydrates typed thread draft references and richPromptJson from getThreadDraft", async () => {
    const fakeBridge = installFakeTauriBridge();
    installTestTransports({
      agent: {
        getThreadDraft: async (threadId) => ({
          threadId,
          prompt: `body-${threadId}`,
          richPromptJson: '{"root":{}}',
          references:
            threadId === "t-valid"
              ? [
                  {
                    relativePath: "src/main.rs",
                    label: "main.rs",
                    kind: "file",
                  },
                ]
              : [],
          skills: [],
          isTruncated: false,
          updatedAt: 1_700_000_000_000,
        }),
        upsertThreadDraft: async (input) => ({
          threadId: input.threadId,
          prompt: input.prompt,
          richPromptJson: input.richPromptJson ?? null,
          references: input.references ?? [],
          skills: input.skills ?? [],
          isTruncated: false,
          updatedAt: 1_700_000_000_000,
        }),
        deleteThreadDraft: async () => true,
      },
    });
    try {
      useDraftStore.getState().reset();
      await useDraftStore.getState().hydrateThreadDraft("t-empty-refs");
      expect(
        useDraftStore.getState().threadRichDrafts["t-empty-refs"]?.references,
      ).toEqual([]);

      await useDraftStore.getState().hydrateThreadDraft("t-valid");
      expect(
        useDraftStore.getState().threadRichDrafts["t-valid"]?.references,
      ).toEqual([
        { relativePath: "src/main.rs", label: "main.rs", kind: "file" },
      ]);
      expect(
        useDraftStore.getState().threadRichDrafts["t-valid"]?.editorStateJson,
      ).toBe('{"root":{}}');
    } finally {
      useDraftStore.getState().reset();
      fakeBridge.restore();
    }
  });
});

describe("settingsStore provider execution defaults persistence and reset-to-Default", () => {
  test("saves model/effort seeds and persists null across reload when reset back to Default", async () => {
    let persisted: DesktopSettings = DEFAULT_DESKTOP_SETTINGS;
    installTestTransports({
      shell: {
        getDesktopSettings: async () => persisted,
        updateDesktopSettings: async (patch) => {
          persisted = applySettingsPatch(persisted, patch);
          return persisted;
        },
      },
    });

    const saved = await useSettingsStore
      .getState()
      .setProviderExecutionDefaults("codex", {
        lastPermissionMode: "auto_edit",
        lastModelId: "gpt-5.4",
        lastReasoningEffort: "high",
      });
    expect(saved).toBe(true);
    expect(
      useSettingsStore.getState().settings.providerInstances.codex,
    ).toMatchObject({
      lastPermissionMode: "auto_edit",
      lastModelId: "gpt-5.4",
      lastReasoningEffort: "high",
    });

    // Reset model and reasoning effort back to Default (`null`).
    const reset = await useSettingsStore
      .getState()
      .setProviderExecutionDefaults("codex", {
        lastPermissionMode: "auto_edit",
        lastModelId: null,
        lastReasoningEffort: null,
      });
    expect(reset).toBe(true);

    // Reload from transport (`getDesktopSettings`) to verify the cleared nulls persisted.
    const reloaded = await getDesktopSettings();
    expect(reloaded.providerInstances.codex?.lastPermissionMode).toBe(
      "auto_edit",
    );
    expect(reloaded.providerInstances.codex?.lastModelId).toBeNull();
    expect(reloaded.providerInstances.codex?.lastReasoningEffort).toBeNull();

    // Verify v1 default built-in instances seed the 5 built-ins and never seed `acp`.
    expect(DEFAULT_DESKTOP_SETTINGS.version).toBe(1);
    expect(
      Object.keys(DEFAULT_DESKTOP_SETTINGS.providerInstances).sort(),
    ).toEqual(["antigravity", "claude", "codex", "opencode", "pi"]);
  });
});

describe("layoutStore right sibling side-pane state", () => {
  test("toggles open state, opens files/changes tabs, and clamps resize width", () => {
    const store = useLayoutStore.getState();
    store.setSidePaneOpen(false);
    store.openSidePaneTab("files");
    store.setSidePaneSize(DEFAULT_SIDE_PANE_SIZE);
    store.setSidePaneOpen(false);

    expect(useLayoutStore.getState().sidePaneOpen).toBe(false);
    expect(useLayoutStore.getState().activeSidePaneTabId).toBe("files");
    expect(useLayoutStore.getState().sidePaneSize).toBe(DEFAULT_SIDE_PANE_SIZE);

    useLayoutStore.getState().toggleSidePane();
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);

    useLayoutStore.getState().openSidePaneTab("changes");
    expect(useLayoutStore.getState().activeSidePaneTabId).toBe("changes");

    useLayoutStore.getState().setSidePaneOpen(false);
    useLayoutStore.getState().openSidePaneTab("files");
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().activeSidePaneTabId).toBe("files");

    useLayoutStore.getState().setSidePaneSize(5);
    expect(useLayoutStore.getState().sidePaneSize).toBe(MIN_SIDE_PANE_SIZE);
    useLayoutStore.getState().setSidePaneSize(95);
    expect(useLayoutStore.getState().sidePaneSize).toBe(MAX_SIDE_PANE_SIZE);
    expect(clampSidePaneSize(Number.NaN)).toBe(DEFAULT_SIDE_PANE_SIZE);

    // Restore clean default state.
    useLayoutStore.getState().closeAllSidePaneTabs();
    useLayoutStore.getState().setSidePaneOpen(false);
    useLayoutStore.getState().setSidePaneSize(DEFAULT_SIDE_PANE_SIZE);
  });

  test("manages dynamic tab order, bulk close, recently closed reopen, and Full View surface", () => {
    const store = useLayoutStore.getState();
    store.closeAllSidePaneTabs();
    useLayoutStore.setState({ recentClosedTabs: [] });
    store.setSidePaneOpen(true);
    expect(useLayoutStore.getState().activeSidePaneTabId).toBe("new-tab");

    const fileA = store.openFileTab({
      rootKey: "ws-1",
      workspaceId: "ws-1",
      worktreePath: null,
      relativePath: "src/a.ts",
    });
    const fileB = store.openFileTab({
      rootKey: "ws-1",
      workspaceId: "ws-1",
      worktreePath: null,
      relativePath: "src/b.ts",
    });
    if (!fileA || !fileB) throw new Error("expected file tabs to open");
    const diffA = store.openDiffTab({
      threadId: "t-1",
      turnId: "turn-1",
      file: {
        path: "src/a.ts",
        oldPath: null,
        kind: "modified",
        additions: 1,
        deletions: 0,
        isBinary: false,
        beforeBlob: "b",
        afterBlob: "a",
      },
    });
    expect(useLayoutStore.getState().sidePaneTabOrder).toEqual([
      fileA,
      fileB,
      diffA,
    ]);

    store.toggleSidePaneFullView();
    expect(useLayoutStore.getState().sidePaneFullView).toBe(true);
    expect(useLayoutStore.getState().fullViewSurface).toBe("side-pane");
    store.setFullViewSurface("conversation");
    expect(useLayoutStore.getState().fullViewSurface).toBe("conversation");

    store.closeOtherSidePaneTabs(fileB);
    expect(useLayoutStore.getState().sidePaneTabOrder).toEqual([fileB]);
    expect(useLayoutStore.getState().activeSidePaneTabId).toBe(fileB);
    expect(useLayoutStore.getState().recentClosedTabs).toHaveLength(2);

    const closedDiff = useLayoutStore
      .getState()
      .recentClosedTabs.find((entry) => entry.tabId === diffA);
    expect(closedDiff).toBeDefined();
    if (closedDiff) {
      store.reopenClosedSidePaneTab(closedDiff.closedId);
      expect(useLayoutStore.getState().activeSidePaneTabId).toBe(diffA);
    }

    store.setSidePaneOpen(false);
    expect(useLayoutStore.getState().sidePaneFullView).toBe(false);
    expect(useLayoutStore.getState().fullViewSurface).toBe("side-pane");
    store.closeAllSidePaneTabs();
  });

  test("enforces LRU bounds for file tabs (16), diff tabs (16), and recent closed tabs (16), resets fullViewSurface, and records builtinTabOpenedAt", () => {
    const store = useLayoutStore.getState();
    store.closeAllSidePaneTabs();
    useLayoutStore.setState({ recentClosedTabs: [], builtinTabOpenedAt: {} });

    store.openSidePaneTab("files");
    expect(useLayoutStore.getState().builtinTabOpenedAt.files).toBeNumber();
    store.openSidePaneTab("changes");
    expect(useLayoutStore.getState().builtinTabOpenedAt.changes).toBeNumber();
    store.openSubagentDirectoryTab("thread-b");
    expect(
      useLayoutStore.getState().builtinTabOpenedAt["subagent-dir"],
    ).toBeNumber();

    store.setSidePaneFullView(true);
    store.setFullViewSurface("conversation");
    store.openFileTab({
      rootKey: "ws-b",
      workspaceId: "ws-b",
      worktreePath: null,
      relativePath: "src/f0.ts",
    });
    expect(useLayoutStore.getState().fullViewSurface).toBe("side-pane");

    // Opening 17 file tabs evicts the oldest non-active tab and stays capped at 16.
    const fileIds: string[] = [];
    for (let i = 1; i <= 17; i += 1) {
      const opened = store.openFileTab({
        rootKey: "ws-b",
        workspaceId: "ws-b",
        worktreePath: null,
        relativePath: `src/f${i}.ts`,
      });
      if (opened) fileIds.push(opened);
    }
    expect(useLayoutStore.getState().fileTabs).toHaveLength(16);
    expect(
      useLayoutStore.getState().fileTabs.some((t) => t.tabId === fileIds[16]),
    ).toBe(true);

    // Opening 17 diff tabs stays capped at 16.
    for (let i = 0; i < 17; i += 1) {
      store.openDiffTab({
        threadId: "thread-b",
        turnId: "turn-b",
        file: {
          path: `src/d${i}.ts`,
          oldPath: null,
          kind: "modified",
          additions: 1,
          deletions: 0,
          isBinary: false,
          beforeBlob: "b",
          afterBlob: "a",
        },
      });
    }
    expect(useLayoutStore.getState().diffTabs).toHaveLength(16);

    // Closing 35 tabs caps recentClosedTabs at 16 newest entries.
    store.closeAllSidePaneTabs();
    expect(useLayoutStore.getState().recentClosedTabs).toHaveLength(16);
    expect(useLayoutStore.getState().builtinTabOpenedAt).toEqual({});
  });

  test("prunes stale thread-bound recently closed snapshots while preserving shared tabs", () => {
    const store = useLayoutStore.getState();
    store.closeAllSidePaneTabs();
    useLayoutStore.setState({ recentClosedTabs: [] });

    store.openSidePaneTab("files");
    store.openFileTab({
      rootKey: "ws-r",
      workspaceId: "ws-r",
      worktreePath: null,
      relativePath: "README.md",
    });
    store.openBrowserTab({ url: "http://localhost:5173/" });
    store.openDiffTab({
      threadId: "thread-del",
      turnId: "turn-1",
      file: {
        path: "src/deleted.ts",
        oldPath: null,
        kind: "modified",
        additions: 1,
        deletions: 0,
        isBinary: false,
        beforeBlob: "b",
        afterBlob: "a",
      },
    });
    store.openSubagentTab({
      threadId: "thread-del",
      turnId: "turn-1",
      itemId: "item-1",
      subagentId: "sub-1",
      nativeSubagentId: "native-1",
      title: "Worker",
    });
    store.openSubagentDirectoryTab("thread-del");
    store.openSideChatTab({
      parentThreadId: "thread-keep",
      childThreadId: "thread-del",
      title: "Child chat",
    });
    store.openDiffTab({
      threadId: "thread-keep",
      turnId: "turn-2",
      file: {
        path: "src/kept.ts",
        oldPath: null,
        kind: "modified",
        additions: 1,
        deletions: 0,
        isBinary: false,
        beforeBlob: "b",
        afterBlob: "a",
      },
    });
    store.closeAllSidePaneTabs();

    store.closeTabsForThread("thread-del");
    const afterDeleteKinds = useLayoutStore
      .getState()
      .recentClosedTabs.map((item) => item.kind);
    expect(afterDeleteKinds).toContain("files");
    expect(afterDeleteKinds).toContain("file");
    expect(afterDeleteKinds).toContain("browser");
    expect(afterDeleteKinds).toContain("diff");
    expect(afterDeleteKinds).not.toContain("subagent");
    expect(afterDeleteKinds).not.toContain("subagent-dir");
    expect(afterDeleteKinds).not.toContain("side-chat");

    store.pruneDynamicTabsForThread("other-thread");
    const afterPruneKinds = useLayoutStore
      .getState()
      .recentClosedTabs.map((item) => item.kind);
    expect(afterPruneKinds).toContain("files");
    expect(afterPruneKinds).toContain("file");
    expect(afterPruneKinds).toContain("browser");
    expect(afterPruneKinds).not.toContain("diff");
  });
});

describe("navigationStore.openProviderSettings & keyed ephemeral cleaner registration", () => {
  test("openProviderSettings routes to Settings -> Providers manage view and ignores deleted or unknown instance IDs", () => {
    const availableIds = Object.keys(
      useSettingsStore.getState().settings.providerInstances,
    );
    useNavigationStore.setState(useNavigationStore.getInitialState(), true);
    useNavigationStore.getState().openProviderSettings("codex", availableIds);
    expect(useNavigationStore.getState().activeView).toBe("settings");
    expect(useNavigationStore.getState().settingsSection).toBe("providers");
    expect(useNavigationStore.getState().marketplaceView).toBe("manage");
    expect(useNavigationStore.getState().selectedSettingsInstanceId).toBe(
      "codex",
    );

    // Passing a deleted or nonexistent instanceId must preserve the previously selected valid instance.
    useNavigationStore
      .getState()
      .openProviderSettings("deleted-custom-id", availableIds);
    expect(useNavigationStore.getState().activeView).toBe("settings");
    expect(useNavigationStore.getState().settingsSection).toBe("providers");
    expect(useNavigationStore.getState().marketplaceView).toBe("manage");
    expect(useNavigationStore.getState().selectedSettingsInstanceId).toBe(
      "codex",
    );
  });

  test("clearThreadEphemeralState advances lastClearedThread signal and clears subscribed feature UI state", () => {
    startShellLifecycleForTests();
    try {
      useDraftStore.getState().setThreadDraft("t-clean", "draft text");
      useQuestionDraftStore.getState().setQuestionDraft("t-clean", "req-1", {
        q1: { mode: "choices", optionIds: ["yes"], text: "" },
      });

      useDraftStore.getState().clearThreadEphemeralState("t-clean");

      expect(useDraftStore.getState().threadDrafts["t-clean"]).toBeUndefined();
      expect(useDraftStore.getState().lastClearedThread?.threadId).toBe(
        "t-clean",
      );
      expect(useQuestionDraftStore.getState().drafts["req-1"]).toBeUndefined();
    } finally {
      stopShellLifecycleForTests();
    }
  });

  test("serializes concurrent adjustUiZoom and cycleTheme mutations in FIFO order and falls back on empty failure messages", async () => {
    const toast = createToastCapture();
    let persisted: DesktopSettings = DEFAULT_DESKTOP_SETTINGS;
    const sentZoomPatches: number[] = [];
    const sentThemes: Array<DesktopSettings["theme"]> = [];
    let failNextSaveWithEmptyError = false;

    try {
      installTestTransports({
        shell: {
          updateDesktopSettings: async (patch) => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            if (failNextSaveWithEmptyError) {
              throw new Error("");
            }
            if (patch.uiZoomPercent != null) {
              sentZoomPatches.push(patch.uiZoomPercent);
            }
            if (patch.theme != null) {
              sentThemes.push(patch.theme);
            }
            persisted = applySettingsPatch(persisted, patch);
            return persisted;
          },
        },
      });

      await Promise.all([
        useSettingsStore.getState().adjustUiZoom(10),
        useSettingsStore.getState().adjustUiZoom(10),
      ]);
      expect(sentZoomPatches).toEqual([110, 120]);
      expect(useSettingsStore.getState().settings.uiZoomPercent).toBe(120);

      await Promise.all([
        useSettingsStore.getState().cycleTheme(),
        useSettingsStore.getState().cycleTheme(),
      ]);
      expect(sentThemes).toEqual(["light", "dark"]);
      expect(useSettingsStore.getState().settings.theme).toBe("dark");

      failNextSaveWithEmptyError = true;
      const failed = await useSettingsStore.getState().adjustUiZoom(10);
      expect(failed).toBe(false);
      expect(toast.latestErrorKey()).toBe("errors.saveSettingsFailed");
    } finally {
      toast.dispose();
    }
  });

  test("serializes rapid 14 -> 15 -> 14 font size reversals and prevents bootstrap() from overwriting early zoom mutations", async () => {
    let persisted: DesktopSettings = {
      ...DEFAULT_DESKTOP_SETTINGS,
      uiFontSize: 14,
      codeFontSize: 13,
      uiZoomPercent: 100,
    };
    const sentUiFontSizes: number[] = [];
    const sentCodeFontSizes: number[] = [];
    let releaseHostBootstrap!: (settings: DesktopSettings) => void;

    installTestTransports({
      shell: {
        getDesktopSettings: () =>
          new Promise<DesktopSettings>((resolve) => {
            releaseHostBootstrap = resolve;
          }),
        getHostInfo: async () => ({
          platform: "windows",
          version: "0.1.0",
          logDir: "/logs",
          trayAvailable: true,
        }),
        updateDesktopSettings: async (patch) => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (patch.uiFontSize != null) {
            sentUiFontSizes.push(patch.uiFontSize);
          }
          if (patch.codeFontSize != null) {
            sentCodeFontSizes.push(patch.codeFontSize);
          }
          persisted = applySettingsPatch(persisted, patch);
          return persisted;
        },
      },
    });

    // 1. Concurrent bootstrap() + early user zoom mutation must preserve the user's zoom.
    useSettingsStore.setState({
      settings: { ...persisted },
      hydrated: false,
    });
    const bootstrapPromise = useSettingsStore.getState().bootstrap();
    const zoomPromise = useSettingsStore.getState().adjustUiZoom(10);
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseHostBootstrap({ ...persisted, uiZoomPercent: 100 });
    await Promise.all([bootstrapPromise, zoomPromise]);
    expect(useSettingsStore.getState().hydrated).toBe(true);
    expect(useSettingsStore.getState().settings.uiZoomPercent).toBe(110);

    // 2. Rapid 14 -> 15 -> 14 reversal must NOT short-circuit the second call.
    await Promise.all([
      useSettingsStore.getState().setUiFontSize(15),
      useSettingsStore.getState().setUiFontSize(14),
    ]);
    expect(sentUiFontSizes).toEqual([15, 14]);
    expect(useSettingsStore.getState().settings.uiFontSize).toBe(14);

    await Promise.all([
      useSettingsStore.getState().setCodeFontSize(14),
      useSettingsStore.getState().setCodeFontSize(13),
    ]);
    expect(sentCodeFontSizes).toEqual([14, 13]);
    expect(useSettingsStore.getState().settings.codeFontSize).toBe(13);
  });
});

describe("draftStore 300ms ADR alignment, forced flush, and persistence error surfacing", () => {
  test("uses 300ms debounce, flushes pending drafts immediately on demand and before confirmExit", async () => {
    expect(DRAFT_PERSIST_DEBOUNCE_MS).toBe(300);

    const fakeBridge = installFakeTauriBridge();
    const events: string[] = [];
    installTestTransports({
      shell: {
        confirmAppExit: async () => {
          events.push("confirmExit");
        },
      },
      agent: {
        upsertThreadDraft: async (input) => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          events.push(`upsert:${input.threadId}:${input.prompt}`);
          return {
            threadId: input.threadId,
            prompt: input.prompt,
            richPromptJson: input.richPromptJson ?? null,
            references: input.references ?? [],
            skills: input.skills ?? [],
            isTruncated: false,
            updatedAt: Date.now(),
          };
        },
        deleteThreadDraft: async () => true,
      },
    });

    try {
      useDraftStore.getState().reset();
      useLifecycleStore.setState({
        exitPrompt: {
          shuttingDown: false,
          activeTurns: [],
          pendingInteractions: [],
          activeWorktreeCreations: [],
          activeCheckpointRestores: [],
          activeGitDeliveries: [],
          activeCompactions: [],
        },
        exitPromptId: 1,
        dismissedExitPromptId: 0,
        exitSettling: false,
      });

      useDraftStore.getState().setThreadDraft("t-flush-1", "first unsent");
      useDraftStore.getState().setThreadDraft("t-flush-2", "second unsent");
      expect(events).toEqual([]);

      await useDraftStore.getState().flushThreadDraft("t-flush-1");
      expect(events).toEqual(["upsert:t-flush-1:first unsent"]);

      await useLifecycleStore.getState().confirmExit();
      expect(events).toEqual([
        "upsert:t-flush-1:first unsent",
        "upsert:t-flush-2:second unsent",
        "confirmExit",
      ]);
    } finally {
      useLifecycleStore.setState({ exitPrompt: null, exitSettling: false });
      useDraftStore.getState().reset();
      fakeBridge.restore();
    }
  });

  test("surfaces draft read and write failures visibly and ignores thread_not_found on delete", async () => {
    const fakeBridge = installFakeTauriBridge();
    const toast = createToastCapture();
    let failGet = true;
    const failUpsert = true;
    let deleteError: unknown = createCommandFailure("thread_not_found");

    installTestTransports({
      agent: {
        getThreadDraft: async (threadId) => {
          if (failGet)
            throw createCommandFailure("database_error", "read locked");
          return {
            threadId,
            prompt: "recovered",
            richPromptJson: null,
            references: [],
            skills: [],
            isTruncated: false,
            updatedAt: 100,
          };
        },
        upsertThreadDraft: async (input) => {
          if (failUpsert) throw new Error("");
          return {
            threadId: input.threadId,
            prompt: input.prompt,
            richPromptJson: input.richPromptJson ?? null,
            references: input.references ?? [],
            skills: input.skills ?? [],
            isTruncated: false,
            updatedAt: 200,
          };
        },
        deleteThreadDraft: async () => {
          if (deleteError) throw deleteError;
          return true;
        },
      },
    });

    try {
      useDraftStore.getState().reset();

      await useDraftStore.getState().hydrateThreadDraft("t-err-read");
      expect(useDraftStore.getState().threadDraftErrors["t-err-read"]).toEqual({
        key: "errors.loadDraftFailed",
        detail: expect.stringContaining("read locked"),
      });
      expect(toast.latestError()).toContain("read locked");

      appToast.dismissAll();
      failGet = false;
      await useDraftStore.getState().hydrateThreadDraft("t-err-read");
      expect(
        useDraftStore.getState().threadDraftErrors["t-err-read"],
      ).toBeUndefined();

      useDraftStore.getState().setThreadDraft("t-err-write", "pending save");
      await useDraftStore.getState().flushThreadDraft("t-err-write");
      expect(useDraftStore.getState().threadDraftErrors["t-err-write"]).toEqual(
        {
          key: "errors.saveDraftFailed",
          detail: null,
        },
      );
      expect(toast.latestErrorKey()).toBe("errors.saveDraftFailed");

      // Repeated failing saves on the same thread keep persistent status without spamming toasts.
      appToast.dismissAll();
      useDraftStore.getState().setThreadDraft("t-err-write", "pending save 2");
      await useDraftStore.getState().flushThreadDraft("t-err-write");
      expect(
        useDraftStore.getState().threadDraftErrors["t-err-write"]?.key,
      ).toBe("errors.saveDraftFailed");
      expect(toast.latestErrorKey()).toBeNull();

      // Clearing an already-deleted thread ignores `thread_not_found`, whereas `database_error` surfaces.
      appToast.dismissAll();
      useDraftStore.getState().clearThreadEphemeralState("t-err-write");
      await new Promise((r) => setTimeout(r, 10));
      expect(toast.latestErrorKey()).toBeNull();
      expect(toast.latestError()).toBeNull();

      deleteError = new Error("");
      useDraftStore.getState().clearThreadEphemeralState("t-err-write");
      await new Promise((r) => setTimeout(r, 10));
      expect(toast.latestErrorKey()).toBe("errors.saveDraftFailed");
      expect(
        useDraftStore.getState().threadDraftErrors["t-err-write"]?.key,
      ).toBe("errors.saveDraftFailed");
    } finally {
      toast.dispose();
      useDraftStore.getState().reset();
      fakeBridge.restore();
    }
  });

  test("serializes delete and upsert draft SQLite writes per thread in FIFO order", async () => {
    const fakeBridge = installFakeTauriBridge();
    const order: string[] = [];
    installTestTransports({
      agent: {
        deleteThreadDraft: async (threadId) => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          order.push(`delete:${threadId}`);
          return true;
        },
        upsertThreadDraft: async (input) => {
          order.push(`upsert:${input.threadId}:${input.prompt}`);
          return {
            threadId: input.threadId,
            prompt: input.prompt,
            richPromptJson: input.richPromptJson ?? null,
            references: input.references ?? [],
            skills: input.skills ?? [],
            isTruncated: false,
            updatedAt: Date.now(),
          };
        },
      },
    });

    try {
      useDraftStore.getState().reset();
      useDraftStore.getState().clearThreadEphemeralState("t-serial");
      useDraftStore.getState().setThreadDraft("t-serial", "retyped");
      await useDraftStore.getState().flushThreadDraft("t-serial");
      expect(order).toEqual(["delete:t-serial", "upsert:t-serial:retyped"]);
    } finally {
      useDraftStore.getState().reset();
      fakeBridge.restore();
    }
  });

  test("retains draftMutationEpochs beyond MAX_CACHED_THREADS up to MAX_THREAD_DRAFTS", async () => {
    const fakeBridge = installFakeTauriBridge();
    let releaseFirstHydration = () => {};
    installTestTransports({
      agent: {
        getThreadDraft: async (threadId) => {
          if (threadId === "t-epoch-0") {
            await new Promise<void>((resolve) => {
              releaseFirstHydration = resolve;
            });
            return {
              threadId,
              prompt: "stale from sqlite",
              richPromptJson: null,
              references: [],
              skills: [],
              isTruncated: false,
              updatedAt: 1,
            };
          }
          return null;
        },
        upsertThreadDraft: async (input) => ({
          threadId: input.threadId,
          prompt: input.prompt,
          richPromptJson: input.richPromptJson ?? null,
          references: input.references ?? [],
          skills: input.skills ?? [],
          isTruncated: false,
          updatedAt: Date.now(),
        }),
        deleteThreadDraft: async () => true,
      },
    });

    try {
      useDraftStore.getState().reset();
      const pending = useDraftStore.getState().hydrateThreadDraft("t-epoch-0");
      useDraftStore.getState().setThreadDraft("t-epoch-0", "fresh local");
      useDraftStore.getState().clearThreadEphemeralState("t-epoch-0");
      // Mutate more than MAX_CACHED_THREADS (20) but fewer than MAX_THREAD_DRAFTS (64) other threads.
      for (let i = 1; i <= MAX_CACHED_THREADS + 5; i += 1) {
        useDraftStore.getState().setThreadDraft(`t-epoch-${i}`, `text-${i}`);
      }
      expect(MAX_THREAD_DRAFTS).toBeGreaterThan(MAX_CACHED_THREADS + 5);
      releaseFirstHydration();
      await pending;
      expect(
        useDraftStore.getState().threadDrafts["t-epoch-0"],
      ).toBeUndefined();
    } finally {
      useDraftStore.getState().reset();
      fakeBridge.restore();
    }
  });

  test("ComposerInsertQueue preserves FIFO order for mixed reference/text inserts and caps at MAX_PENDING_COMPOSER_INSERTS", () => {
    useDraftStore.getState().reset();
    const detach = useDraftStore.getState().attachComposerReferenceTarget();
    try {
      for (let i = 0; i < MAX_PENDING_COMPOSER_INSERTS + 4; i += 1) {
        if (i % 2 === 0) {
          expect(
            useDraftStore.getState().enqueueComposerInsert({
              kind: "reference",
              reference: {
                relativePath: `src/file-${i}.ts`,
                label: `file-${i}.ts`,
                kind: "file",
              },
            }),
          ).toBe(true);
        } else {
          expect(
            useDraftStore.getState().enqueueComposerInsert({
              kind: "text",
              text: `quote-${i}`,
              source: "terminal",
            }),
          ).toBe(true);
        }
      }
      const queued = useDraftStore.getState().pendingComposerInserts;
      expect(queued).toHaveLength(MAX_PENDING_COMPOSER_INSERTS);
      expect(queued[0]?.kind).toBe("reference");
      if (queued[0]?.kind === "reference") {
        expect(queued[0].reference.relativePath).toBe("src/file-4.ts");
      }
      const last = queued[queued.length - 1];
      expect(last?.kind).toBe("text");
      if (last?.kind === "text") {
        expect(last.text).toBe(`quote-${MAX_PENDING_COMPOSER_INSERTS + 3}`);
      }
    } finally {
      detach();
      useDraftStore.getState().reset();
    }
  });

  test("preserves persisted draft references when richPromptJson is null during hydrateThreadDraft", async () => {
    const fakeBridge = installFakeTauriBridge();
    installTestTransports({
      agent: {
        getThreadDraft: async (threadId) => ({
          threadId,
          prompt: "Inspect @app.ts",
          richPromptJson: null,
          references: [
            {
              relativePath: "src/app.ts",
              label: "app.ts",
              kind: "file",
            },
          ],
          skills: [],
          isTruncated: false,
          updatedAt: 500,
        }),
      },
    });

    try {
      useDraftStore.getState().reset();
      await useDraftStore.getState().hydrateThreadDraft("t-refs-only");
      expect(useDraftStore.getState().threadDrafts["t-refs-only"]).toBe(
        "Inspect @app.ts",
      );
      expect(useDraftStore.getState().threadRichDrafts["t-refs-only"]).toEqual({
        editorStateJson: "",
        references: [
          {
            relativePath: "src/app.ts",
            label: "app.ts",
            kind: "file",
          },
        ],
      });
    } finally {
      useDraftStore.getState().reset();
      fakeBridge.restore();
    }
  });

  test("moveQuotes preserves siblings at MAX_CACHED_THREADS and 9th side-chat eviction clears quotes", () => {
    const quotes = useSelectionQuoteStore.getState();
    quotes.reset();
    useLayoutStore.getState().pruneDynamicTabsForThread(null);
    try {
      for (let i = 0; i < MAX_CACHED_THREADS; i += 1) {
        quotes.appendQuote(`scope-${i}`, {
          id: `q-${i}`,
          sourceKind: "assistant",
          text: `quote-${i}`,
        });
      }
      expect(
        Object.keys(useSelectionQuoteStore.getState().quotesByScope),
      ).toHaveLength(MAX_CACHED_THREADS);
      useSelectionQuoteStore.getState().moveQuotes("scope-0", "scope-new");
      const afterMove = useSelectionQuoteStore.getState().quotesByScope;
      expect(Object.keys(afterMove)).toHaveLength(MAX_CACHED_THREADS);
      expect(afterMove["scope-0"]).toBeUndefined();
      expect(afterMove["scope-1"]).toBeDefined();
      expect(afterMove["scope-new"]?.[0]?.text).toBe("quote-0");

      const firstTabId = useLayoutStore.getState().openSideChatTab({
        parentThreadId: "parent-evict",
        childThreadId: null,
        draftKey: "d-0",
        title: "Draft 0",
      });
      useSelectionQuoteStore.getState().appendQuote(firstTabId, {
        id: "q-evict",
        sourceKind: "assistant",
        text: "evict me",
      });
      for (let i = 1; i <= 8; i += 1) {
        useLayoutStore.getState().openSideChatTab({
          parentThreadId: "parent-evict",
          childThreadId: null,
          draftKey: `d-${i}`,
          title: `Draft ${i}`,
        });
      }
      expect(
        useSelectionQuoteStore.getState().quotesByScope[firstTabId],
      ).toBeUndefined();
    } finally {
      useSelectionQuoteStore.getState().reset();
      useLayoutStore.getState().pruneDynamicTabsForThread(null);
    }
  });

  test("persists and hydrates skills-only thread drafts", async () => {
    const fakeBridge = installFakeTauriBridge();
    const persisted = new Map<
      string,
      {
        prompt: string;
        richPromptJson: string | null;
        references: { relativePath: string; label: string; kind: "file" }[];
        skills: {
          name: string;
          path: string | null;
          userInvocationOnly: boolean;
        }[];
      }
    >();
    const skill = {
      name: "code-review",
      path: "/skills/code-review/SKILL.md",
      userInvocationOnly: false,
    };
    installTestTransports({
      agent: {
        getThreadDraft: async (threadId) => {
          const row = persisted.get(threadId);
          return row
            ? { threadId, ...row, isTruncated: false, updatedAt: 999 }
            : null;
        },
        upsertThreadDraft: async (input) => {
          const row = {
            prompt: input.prompt,
            richPromptJson: input.richPromptJson ?? null,
            references: (input.references ?? []) as {
              relativePath: string;
              label: string;
              kind: "file";
            }[],
            skills: input.skills ?? [],
          };
          persisted.set(input.threadId, row);
          return {
            threadId: input.threadId,
            ...row,
            isTruncated: false,
            updatedAt: 1000,
          };
        },
        deleteThreadDraft: async (threadId) => {
          persisted.delete(threadId);
          return true;
        },
      },
    });
    try {
      useDraftStore.getState().reset();
      useDraftStore.getState().setThreadDraft("t-skills", "", {
        editorStateJson: "",
        references: [],
        skills: [skill],
      });
      await useDraftStore.getState().flushThreadDraft("t-skills");
      expect(persisted.get("t-skills")?.skills).toEqual([skill]);

      useDraftStore.getState().reset();
      await useDraftStore.getState().hydrateThreadDraft("t-skills");
      expect(useDraftStore.getState().threadDrafts["t-skills"]).toBe("");
      expect(
        useDraftStore.getState().threadRichDrafts["t-skills"]?.skills,
      ).toEqual([skill]);
    } finally {
      useDraftStore.getState().reset();
      fakeBridge.restore();
    }
  });

  test("reserves bounded metadata budget for references and skills before truncating oversized body and clears rich JSON", async () => {
    const fakeBridge = installFakeTauriBridge();
    const persisted = new Map<
      string,
      {
        prompt: string;
        richPromptJson: string | null;
        references: unknown[];
        skills: unknown[];
      }
    >();
    installTestTransports({
      agent: {
        upsertThreadDraft: async (input) => {
          persisted.set(input.threadId, {
            prompt: input.prompt,
            richPromptJson: input.richPromptJson ?? null,
            references: input.references ?? [],
            skills: input.skills ?? [],
          });
          return {
            threadId: input.threadId,
            prompt: input.prompt,
            richPromptJson: input.richPromptJson ?? null,
            references: input.references ?? [],
            skills: input.skills ?? [],
            isTruncated: true,
            updatedAt: 2000,
          };
        },
        deleteThreadDraft: async () => true,
      },
    });
    const ref = {
      relativePath: "src/main.rs",
      label: "main.rs",
      kind: "file" as const,
    };
    const skill = {
      name: "tdd",
      path: ".agents/skills/tdd/SKILL.md",
      userInvocationOnly: false,
    };

    try {
      useDraftStore.getState().reset();
      const hugeBody = "中".repeat(Math.ceil(MAX_THREAD_DRAFT_BYTES / 3) + 200);
      useDraftStore.getState().setThreadDraft("t-over-body", hugeBody, {
        editorStateJson: '{"root":{"children":[]}}',
        references: [ref],
        skills: [skill],
      });
      await useDraftStore.getState().flushThreadDraft("t-over-body");

      const state = useDraftStore.getState();
      const keptBody = state.threadDrafts["t-over-body"] ?? "";
      const keptRich = state.threadRichDrafts["t-over-body"];
      expect(state.threadDraftTruncated["t-over-body"]).toBe(true);
      expect(keptRich).toEqual({
        editorStateJson: "",
        references: [ref],
        skills: [skill],
      });
      const refsBytes = utf8ByteLength(JSON.stringify([ref]));
      const skillsBytes = utf8ByteLength(JSON.stringify([skill]));
      expect(
        utf8ByteLength(keptBody) + refsBytes + skillsBytes,
      ).toBeLessThanOrEqual(MAX_THREAD_DRAFT_BYTES);
      expect(utf8ByteLength(keptBody)).toBeGreaterThan(
        MAX_THREAD_DRAFT_BYTES - refsBytes - skillsBytes - 4,
      );
      expect(persisted.get("t-over-body")).toEqual({
        prompt: keptBody,
        richPromptJson: null,
        references: [ref],
        skills: [skill],
      });

      // Pathological >64 KiB metadata alongside an oversized body must stay bounded so prompt retains >=192 KiB.
      const manyRefs = Array.from({ length: 400 }, (_, idx) => ({
        relativePath: `dir/${"segment/".repeat(25)}file-${idx}.ts`,
        label: `file-${idx}.ts`,
        kind: "file" as const,
      }));
      useDraftStore.getState().setThreadDraft("t-huge-meta", hugeBody, {
        editorStateJson: '{"root":{}}',
        references: manyRefs,
        skills: [skill],
      });
      const metaState = useDraftStore.getState();
      const metaBody = metaState.threadDrafts["t-huge-meta"] ?? "";
      const metaRich = metaState.threadRichDrafts["t-huge-meta"];
      const keptRefsBytes = metaRich?.references.length
        ? utf8ByteLength(JSON.stringify(metaRich.references))
        : 0;
      const keptSkillsBytes = metaRich?.skills?.length
        ? utf8ByteLength(JSON.stringify(metaRich.skills))
        : 0;
      expect(metaRich?.editorStateJson).toBe("");
      expect(keptRefsBytes + keptSkillsBytes).toBeLessThanOrEqual(64 * 1024);
      expect(utf8ByteLength(metaBody)).toBeGreaterThanOrEqual(192 * 1024 - 4);
      expect(
        utf8ByteLength(metaBody) + keptRefsBytes + keptSkillsBytes,
      ).toBeLessThanOrEqual(MAX_THREAD_DRAFT_BYTES);
    } finally {
      useDraftStore.getState().reset();
      fakeBridge.restore();
    }
  });
});
