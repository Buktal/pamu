/**
 * Verifies per-workspace terminal tab lifecycle, cold-launch lazy creation, empty-workspace guard,
 * stable tab numbering & smallest-number reuse, workspace isolation, collapse keepalive vs close
 * termination, concurrency-cap inline notices, and drawer height persistence.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type CreateTerminalInput,
  MAX_ACTIVE_TERMINALS_GLOBAL,
  type TerminalSessionInfo,
  type Workspace,
} from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { CommandFailure } from "@/agent/errors";
import { resolveShellTerminalExecutionRoot } from "@/features/shell/ShellCanvasLayout";
import {
  allocateNextTabLabel,
  clampTerminalDrawerSize,
  classifyTerminalError,
  createTerminalStore,
  DEFAULT_TERMINAL_DRAWER_SIZE,
  dispatchPendingTerminalCommand,
  formatShellDisplayName,
  getExecutionRootTerminalState,
  MAX_TERMINAL_DRAWER_SIZE,
  MIN_TERMINAL_DRAWER_SIZE,
  type TerminalExecutionRootRef,
} from "@/features/terminal/terminalStore";
import {
  buildExecutionRootKey,
  deriveExecutionRootContext,
} from "@/lib/executionRoot";

// Creates a main execution-root terminal ref fixture.
function mainRootRef(
  workspaceId: string,
  workspaceName: string,
): TerminalExecutionRootRef {
  return {
    workspaceId,
    worktreePath: null,
    rootKey: buildExecutionRootKey(workspaceId, null),
    workspaceName,
  };
}

interface FakeTerminalBackend {
  sessions: Map<string, TerminalSessionInfo>;
  createCalls: CreateTerminalInput[];
  closeCalls: string[];
  stopCalls: string[];
  restartCalls: string[];
  clearCalls: string[];
  failNextCreateWith: Error | null;
  install: (overrides?: {
    createTerminal?: (
      input: CreateTerminalInput,
    ) => Promise<TerminalSessionInfo>;
    closeTerminal?: (terminalId: string) => Promise<void>;
    listTerminals?: (
      workspaceId?: string | null,
    ) => Promise<TerminalSessionInfo[]>;
  }) => void;
  defaultCreateTerminal: (
    input: CreateTerminalInput,
  ) => Promise<TerminalSessionInfo>;
}

// Creates a deterministic in-memory terminal backend installed onto the shared test transport seam.
function createFakeTerminalBackend(): FakeTerminalBackend {
  const sessions = new Map<string, TerminalSessionInfo>();
  const createCalls: CreateTerminalInput[] = [];
  const closeCalls: string[] = [];
  const stopCalls: string[] = [];
  const restartCalls: string[] = [];
  const clearCalls: string[] = [];
  let seq = 1;

  const defaultCreateTerminal = async (
    input: CreateTerminalInput,
  ): Promise<TerminalSessionInfo> => {
    createCalls.push(input);
    if (backend.failNextCreateWith) {
      const err = backend.failNextCreateWith;
      backend.failNextCreateWith = null;
      throw err;
    }
    const activeGlobal = [...sessions.values()].filter(
      (s) => s.status === "running" || s.status === "starting",
    ).length;
    if (activeGlobal >= MAX_ACTIVE_TERMINALS_GLOBAL) {
      throw new CommandFailure({
        code: "terminal_global_limit_reached",
        message: "全局活跃终端数量已达上限",
      });
    }
    const id = `term-${seq++}`;
    const now = Date.now();
    const session: TerminalSessionInfo = {
      terminalId: id,
      workspaceId: input.workspaceId,
      worktreePath: input.worktreePath ?? null,
      executionRootKey: input.worktreePath ?? "",
      cwd: `/workspaces/${input.workspaceId}`,
      shell: input.shell ?? "pwsh.exe",
      label: input.label ?? input.workspaceId,
      status: "running",
      pid: 2000 + seq,
      exitCode: null,
      exitSignal: null,
      cols: input.cols ?? 80,
      rows: input.rows ?? 24,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    sessions.set(id, session);
    return { ...session };
  };

  const baseHandlers = {
    createTerminal: defaultCreateTerminal,
    async listTerminals(workspaceId?: string | null) {
      return [...sessions.values()]
        .filter((s) => !workspaceId || s.workspaceId === workspaceId)
        .map((s) => ({ ...s }));
    },
    async stopTerminal(terminalId: string) {
      stopCalls.push(terminalId);
      const existing = sessions.get(terminalId);
      if (!existing) throw new Error("终端会话不存在");
      const updated: TerminalSessionInfo = {
        ...existing,
        status: "exited",
        pid: null,
        exitCode: 0,
        exitSignal: null,
        updatedAt: Date.now(),
      };
      sessions.set(terminalId, updated);
      return { ...updated };
    },
    async restartTerminal(terminalId: string) {
      restartCalls.push(terminalId);
      const existing = sessions.get(terminalId);
      if (!existing) throw new Error("终端会话不存在");
      const updated: TerminalSessionInfo = {
        ...existing,
        status: "running",
        pid: 3000 + seq++,
        exitCode: null,
        exitSignal: null,
        error: null,
        updatedAt: Date.now(),
      };
      sessions.set(terminalId, updated);
      return { ...updated };
    },
    async clearTerminal(terminalId: string) {
      clearCalls.push(terminalId);
    },
    async closeTerminal(terminalId: string) {
      closeCalls.push(terminalId);
      sessions.delete(terminalId);
    },
  };

  const backend: FakeTerminalBackend = {
    sessions,
    createCalls,
    closeCalls,
    stopCalls,
    restartCalls,
    clearCalls,
    failNextCreateWith: null,
    defaultCreateTerminal,
    install(overrides) {
      installTestTransports({
        agent: {
          ...baseHandlers,
          ...overrides,
        },
      });
    },
  };
  backend.install();
  return backend;
}

afterEach(() => {
  resetTestTransports();
  if (typeof window !== "undefined" && window.localStorage) {
    window.localStorage.clear();
  }
});

describe("terminalStore lifecycle & workspace isolation", () => {
  test("never auto-opens or auto-spawns on cold launch, and does not spawn when no workspace is selected", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore();

    // Cold launch defaults: closed, zero PTYs created.
    expect(store.getState().drawerOpen).toBe(false);
    expect(backend.createCalls).toHaveLength(0);

    // Opening with no workspace selected opens the empty state without calling createTerminal.
    await store.getState().openDrawerForRoot(null);
    expect(store.getState().drawerOpen).toBe(true);
    expect(backend.createCalls).toHaveLength(0);

    // Toggling closes cleanly.
    await store.getState().toggleDrawerForRoot(null);
    expect(store.getState().drawerOpen).toBe(false);
    expect(backend.createCalls).toHaveLength(0);
  });

  test("lazily creates the first tab on open, keeps PTYs alive on collapse and workspace switch, and collapses on closing last tab", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore();
    const rootA = mainRootRef("ws-a", "Pamu");
    const rootB = mainRootRef("ws-b", "Docs");

    // Opening for Workspace A lazily creates its first tab.
    await store.getState().openDrawerForRoot(rootA);
    expect(store.getState().drawerOpen).toBe(true);
    expect(backend.createCalls).toHaveLength(1);
    const sliceA = getExecutionRootTerminalState(
      store.getState().byRoot,
      rootA.rootKey,
    );
    expect(sliceA.tabs.map((t) => t.label)).toEqual(["Pamu"]);
    expect(sliceA.activeTerminalId).toBe(sliceA.tabs[0]?.terminalId ?? null);

    // Collapsing drawer does NOT call closeTerminal — PTY stays alive in backend.
    await store.getState().toggleDrawerForRoot(rootA);
    expect(store.getState().drawerOpen).toBe(false);
    expect(backend.closeCalls).toHaveLength(0);
    expect(backend.sessions.size).toBe(1);

    // Re-opening drawer reuses existing tab instead of spawning a second PTY.
    await store.getState().openDrawerForRoot(rootA);
    expect(store.getState().drawerOpen).toBe(true);
    expect(backend.createCalls).toHaveLength(1);

    // Switching to blank Workspace B (sync only) never auto-spawns a PTY and leaves Workspace A alive.
    await store.getState().syncTerminalsForRoot(rootB);
    expect(backend.createCalls).toHaveLength(1);
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, rootB.rootKey)
        .tabs,
    ).toHaveLength(0);
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, rootA.rootKey)
        .tabs,
    ).toHaveLength(1);

    // Explicitly creating a tab in Workspace B isolates it from Workspace A.
    const tabB = await store.getState().createTab(rootB);
    expect(tabB?.label).toBe("Docs");
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, rootA.rootKey)
        .tabs,
    ).toHaveLength(1);
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, rootB.rootKey)
        .tabs,
    ).toHaveLength(1);

    // Closing the only tab in Workspace B calls closeTerminal and collapses the drawer.
    if (!tabB) throw new Error("Expected tabB");
    await store.getState().closeTab(rootB.rootKey, tabB.terminalId);
    expect(backend.closeCalls).toEqual([tabB.terminalId]);
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, rootB.rootKey)
        .tabs,
    ).toHaveLength(0);
    expect(store.getState().drawerOpen).toBe(false);
    // Workspace A's terminal remains untouched and alive in backend.
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, rootA.rootKey)
        .tabs,
    ).toHaveLength(1);
    expect(backend.sessions.size).toBe(1);
  });

  test("preserves stable tab numbering without renaming remaining tabs and reuses smallest free positive integer", async () => {
    expect(allocateNextTabLabel("Pamu", [])).toBe("Pamu");
    expect(allocateNextTabLabel("Pamu", ["Pamu"])).toBe("Pamu 2");
    expect(allocateNextTabLabel("Pamu", ["Pamu 2", "Pamu 3"])).toBe("Pamu");
    expect(allocateNextTabLabel("Pamu", ["Pamu", "Pamu 3"])).toBe("Pamu 2");
    expect(
      formatShellDisplayName("C:\\Program Files\\PowerShell\\7\\pwsh.exe"),
    ).toBe("pwsh");
    expect(formatShellDisplayName("/bin/zsh")).toBe("zsh");

    createFakeTerminalBackend();
    const store = createTerminalStore();
    const root = mainRootRef("ws-num", "Pamu");

    const t1 = await store.getState().createTab(root);
    const t2 = await store.getState().createTab(root);
    const t3 = await store.getState().createTab(root);
    expect([t1?.label, t2?.label, t3?.label]).toEqual([
      "Pamu",
      "Pamu 2",
      "Pamu 3",
    ]);

    // Close tab #2 ("Pamu 2"): remaining tabs keep exact names ("Pamu", "Pamu 3").
    if (!t1 || !t2 || !t3) throw new Error("Expected 3 tabs");
    store.getState().setDrawerOpen(true);
    await store.getState().closeTab(root.rootKey, t2.terminalId);
    expect(
      getExecutionRootTerminalState(
        store.getState().byRoot,
        root.rootKey,
      ).tabs.map((t) => t.label),
    ).toEqual(["Pamu", "Pamu 3"]);
    expect(store.getState().drawerOpen).toBe(true);

    // Close tab #1 ("Pamu"): remaining tab stays "Pamu 3".
    await store.getState().closeTab(root.rootKey, t1.terminalId);
    expect(
      getExecutionRootTerminalState(
        store.getState().byRoot,
        root.rootKey,
      ).tabs.map((t) => t.label),
    ).toEqual(["Pamu 3"]);

    // Creating new tabs reuses 1 ("Pamu") then 2 ("Pamu 2") before 4 ("Pamu 4").
    const reused1 = await store.getState().createTab(root);
    const reused2 = await store.getState().createTab(root);
    const next4 = await store.getState().createTab(root);
    expect([reused1?.label, reused2?.label, next4?.label]).toEqual([
      "Pamu",
      "Pamu 2",
      "Pamu 4",
    ]);
  });

  test("allows >4 tabs in one workspace and surfaces inline global-limit notice at 64 without closing existing tabs", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore();
    const root1 = mainRootRef("ws-1", "Alpha");
    const root2 = mainRootRef("ws-2", "Beta");
    const root3 = mainRootRef("ws-3", "Gamma");

    // Single execution root accepts 6 tabs (> old per-root cap of 4).
    for (let i = 0; i < 6; i += 1) {
      expect(await store.getState().createTab(root1)).not.toBeNull();
    }
    const existingIds = getExecutionRootTerminalState(
      store.getState().byRoot,
      root1.rootKey,
    ).tabs.map((t) => t.terminalId);
    expect(existingIds).toHaveLength(6);

    // Fill workspace 2 with remaining tabs (reaching exact global cap of 64 active PTYs).
    for (let i = 0; i < MAX_ACTIVE_TERMINALS_GLOBAL - 6; i += 1) {
      expect(await store.getState().createTab(root2)).not.toBeNull();
    }
    expect(backend.sessions.size).toBe(MAX_ACTIVE_TERMINALS_GLOBAL);

    // 65th global PTY in workspace 3 triggers globalLimit inline notice without evicting any existing tab.
    expect(await store.getState().createTab(root3)).toBeNull();
    const slice3 = getExecutionRootTerminalState(
      store.getState().byRoot,
      root3.rootKey,
    );
    expect(slice3.notice?.kind).toBe("globalLimit");
    expect(backend.sessions.size).toBe(MAX_ACTIVE_TERMINALS_GLOBAL);
    expect(backend.closeCalls).toHaveLength(0);
  });

  test("retains actionable creationError on initial start failure and clears it on retry", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore();
    const root = mainRootRef("ws-err", "MovedRepo");

    backend.failNextCreateWith = new Error("工作区目录不存在或已移动");
    await store.getState().openDrawerForRoot(root);
    const failedSlice = getExecutionRootTerminalState(
      store.getState().byRoot,
      root.rootKey,
    );
    expect(failedSlice.tabs).toHaveLength(0);
    expect(failedSlice.creationError).toContain("工作区目录不存在");

    // Retry succeeds and clears creationError.
    const retried = await store.getState().createTab(root);
    expect(retried).not.toBeNull();
    const recoveredSlice = getExecutionRootTerminalState(
      store.getState().byRoot,
      root.rootKey,
    );
    expect(recoveredSlice.creationError).toBeNull();
    expect(recoveredSlice.tabs).toHaveLength(1);
  });

  test("clamps drawer height preference cleanly", () => {
    createFakeTerminalBackend();
    const store = createTerminalStore();

    expect(store.getState().drawerSize).toBe(DEFAULT_TERMINAL_DRAWER_SIZE);
    store.getState().setDrawerSize(5);
    expect(store.getState().drawerSize).toBe(MIN_TERMINAL_DRAWER_SIZE);
    store.getState().setDrawerSize(99);
    expect(store.getState().drawerSize).toBe(MAX_TERMINAL_DRAWER_SIZE);
    expect(clampTerminalDrawerSize(Number.NaN)).toBe(
      DEFAULT_TERMINAL_DRAWER_SIZE,
    );
  });

  test("classifies >64 KiB write rejection, preserves retryable create error with existing tabs, and matches terminal_not_found on closeTab", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore();
    const root = mainRootRef("ws-codes", "Codes");

    const first = await store.getState().createTab(root);
    expect(first).not.toBeNull();

    // Oversized paste error (>64 KiB) classifies cleanly as `writeTooLarge` and surfaces inline notice.
    const writeErr = new CommandFailure({
      code: "terminal_write_too_large",
      message: "单次终端输入超过 64 KiB 上限",
    });
    if (!first) throw new Error("Expected first tab");
    expect(classifyTerminalError(writeErr).kind).toBe("writeTooLarge");
    store.getState().reportWriteError(first.terminalId, writeErr);
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, root.rootKey)
        .notice?.kind,
    ).toBe("writeTooLarge");

    // Create failure when workspace already has existing tabs sets a retryable inline notice without losing existing tabs.
    backend.failNextCreateWith = new Error("工作区目录已被移动");
    expect(await store.getState().createTab(root)).toBeNull();
    const afterFailedSecond = getExecutionRootTerminalState(
      store.getState().byRoot,
      root.rootKey,
    );
    expect(afterFailedSecond.tabs).toHaveLength(1);
    expect(afterFailedSecond.notice?.kind).toBe("error");
    expect(afterFailedSecond.notice?.retryable).toBe(true);
    expect(afterFailedSecond.notice?.message).toContain("工作区目录已被移动");

    // closeTab removes locally when host responds with `terminal_not_found`,
    // and keeps the tab with an inline notice for non-not-found host failures.
    if (!first) throw new Error("Expected first tab");
    backend.install({
      async closeTerminal() {
        throw new Error("permission denied");
      },
    });
    const flakyStore = createTerminalStore();
    await flakyStore.getState().syncTerminalsForRoot(root);
    await flakyStore.getState().closeTab(root.rootKey, first.terminalId);
    expect(
      getExecutionRootTerminalState(flakyStore.getState().byRoot, root.rootKey)
        .tabs,
    ).toHaveLength(1);
    expect(
      getExecutionRootTerminalState(flakyStore.getState().byRoot, root.rootKey)
        .notice?.kind,
    ).toBe("error");

    backend.install({
      async closeTerminal() {
        throw new CommandFailure({
          code: "terminal_not_found",
          message: "already gone",
        });
      },
    });
    const goneStore = createTerminalStore();
    await goneStore.getState().syncTerminalsForRoot(root);
    await goneStore.getState().closeTab(root.rootKey, first.terminalId);
    expect(
      getExecutionRootTerminalState(goneStore.getState().byRoot, root.rootKey)
        .tabs,
    ).toHaveLength(0);
  });

  test("dispatchPendingTerminalCommand opens drawer before createTab, preserves custom label, and handles write errors", async () => {
    const backend = createFakeTerminalBackend();
    const events: string[] = [];
    const store = createTerminalStore();
    backend.install({
      async createTerminal(input) {
        events.push(
          `create:${input.label}:drawer=${store.getState().drawerOpen}`,
        );
        return backend.defaultCreateTerminal(input);
      },
    });
    const root = mainRootRef("ws-cmd", "Pamu");

    const customTab = await store
      .getState()
      .createTab(root, { label: "Auth Login" });
    expect(customTab?.label).toBe("Auth Login");
    events.length = 0;
    store.getState().setDrawerOpen(false);

    await dispatchPendingTerminalCommand(
      {
        seq: 1,
        root,
        title: "OpenCode Auth",
        command: "opencode auth login",
      },
      store.getState(),
      async (input) => {
        events.push(`write:${input.terminalId}:${input.data}`);
        throw new Error("PTY pipe closed");
      },
    );

    expect(store.getState().drawerOpen).toBe(true);
    expect(events[0]).toBe("create:OpenCode Auth:drawer=true");
    expect(events[1]).toContain(":opencode auth login\n");
    const notice = getExecutionRootTerminalState(
      store.getState().byRoot,
      root.rootKey,
    ).notice;
    expect(notice?.kind).toBe("error");
    expect(notice?.message).toContain("PTY pipe closed");
  });

  test("tracks commandTargetRoot across Settings/Onboarding command handoff and restores worktree bucket on Home", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore();
    const ws1: Workspace = {
      id: "ws-1",
      path: "/repo/pamu",
      name: "Pamu",
      available: true,
      isGitRepo: true,
      gitBranch: "main",
      lastOpenedAt: 1000,
      defaultInstanceId: null,
      defaultModelId: null,
      defaultPermissionMode: null,
      autoRunWorktreeSetup: false,
    };
    const mainRoot = mainRootRef("ws-1", "Pamu");
    const wtRoot = deriveExecutionRootContext({
      workspace: ws1,
      thread: {
        id: "thread-wt",
        workspaceId: "ws-1",
        workspace: "/repo/.wt/feat-a",
        worktreePath: "/repo/.wt/feat-a",
        worktreeBranch: "feat-a",
        executionRootAvailable: true,
        provider: {
          provider: "claude",
          instanceId: "claude",
          executablePath: null,
          serverUrl: null,
          providerConfig: null,
        },
        instanceId: "claude",
        instanceDisplayName: null,
        instanceAccentColor: null,
        instanceDeleted: false,
        title: "Worktree Thread",
        isTitleLocked: false,
        nativeSessionId: null,
        forkedFromThreadId: null,
        forkedFromTurnId: null,
        forkedFromTurnOrdinal: null,
        importSourceProviderId: null,
        isImportHistoryTruncated: false,
        importedAt: null,
        contextUsage: null,
        isContextUsagePending: false,
        permissionMode: "auto_edit",
        modelId: null,
        reasoningEffort: null,
        pinnedAt: null,
        archivedAt: null,
        createdAt: 1000,
        updatedAt: 1000,
      },
    });
    if (!wtRoot)
      throw new Error("expected derived worktree ExecutionRootContext");

    // Dispatched command records commandTargetRoot so drawer switches away from an active worktree thread.
    await dispatchPendingTerminalCommand(
      {
        seq: 2,
        root: mainRoot,
        title: "Claude Install",
        command: "npm i -g @anthropic-ai/claude-code",
      },
      store.getState(),
      async () => {},
    );
    expect(store.getState().commandTargetRoot).toEqual(mainRoot);
    expect(
      resolveShellTerminalExecutionRoot({
        activeView: "settings",
        showOnboarding: false,
        commandTargetRoot: store.getState().commandTargetRoot,
        activeExecutionRoot: wtRoot,
        workspaces: [ws1],
      })?.rootKey,
    ).toBe(mainRoot.rootKey);
    expect(
      resolveShellTerminalExecutionRoot({
        activeView: "home",
        showOnboarding: true,
        commandTargetRoot: store.getState().commandTargetRoot,
        activeExecutionRoot: wtRoot,
        workspaces: [ws1],
      })?.rootKey,
    ).toBe(mainRoot.rootKey);

    // Closing drawer or returning to Home clears override and restores active worktree bucket.
    store.getState().setDrawerOpen(false);
    expect(store.getState().commandTargetRoot).toBeNull();
    expect(
      resolveShellTerminalExecutionRoot({
        activeView: "home",
        showOnboarding: false,
        commandTargetRoot: store.getState().commandTargetRoot,
        activeExecutionRoot: wtRoot,
        workspaces: [ws1],
      })?.rootKey,
    ).toBe(wtRoot.rootKey);

    // Closing the last tab via closeTab collapses the drawer and clears commandTargetRoot too.
    store.getState().setCommandTargetRoot(mainRoot);
    const [lastSessionId] = backend.sessions.keys();
    if (!lastSessionId) throw new Error("expected remaining terminal session");
    await store.getState().closeTab(mainRoot.rootKey, lastSessionId);
    expect(store.getState().drawerOpen).toBe(false);
    expect(store.getState().commandTargetRoot).toBeNull();

    // Pruning the root or workspace also clears matching commandTargetRoot.
    store.getState().setCommandTargetRoot(mainRoot);
    store.getState().pruneExecutionRoot(mainRoot.rootKey);
    expect(store.getState().commandTargetRoot).toBeNull();
    store.getState().setCommandTargetRoot(mainRoot);
    store.getState().pruneWorkspaceRoots(mainRoot.workspaceId);
    expect(store.getState().commandTargetRoot).toBeNull();
  });

  test("guards against late listTerminals overwrites, mid-sync drawer close orphan spawns, and toggleDrawerForRoot override leaks", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore();
    const root = mainRootRef("ws-race", "RaceRepo");

    // 1. A slow listTerminals response resolving after createTab must NOT wipe the newly created tab.
    let releaseSlowList!: (sessions: TerminalSessionInfo[]) => void;
    backend.install({
      listTerminals: () =>
        new Promise<TerminalSessionInfo[]>((resolve) => {
          releaseSlowList = resolve;
        }),
    });

    const syncPromise = store.getState().syncTerminalsForRoot(root);
    const created = await store.getState().createTab(root, { label: "Fresh" });
    expect(created).not.toBeNull();
    releaseSlowList([]);
    await syncPromise;

    const afterRace = getExecutionRootTerminalState(
      store.getState().byRoot,
      root.rootKey,
    );
    expect(afterRace.tabs).toHaveLength(1);
    expect(afterRace.tabs[0]?.terminalId).toBe(created?.terminalId ?? "");

    // 2. Closing the drawer while openDrawerForRoot awaits listTerminals must NOT spawn an orphan PTY.
    const root2 = mainRootRef("ws-abort", "AbortRepo");
    let releaseAbortList!: (sessions: TerminalSessionInfo[]) => void;
    backend.install({
      listTerminals: () =>
        new Promise<TerminalSessionInfo[]>((resolve) => {
          releaseAbortList = resolve;
        }),
    });

    const createsBeforeAbort = backend.createCalls.length;
    const openPromise = store.getState().openDrawerForRoot(root2);
    expect(store.getState().drawerOpen).toBe(true);
    store.getState().setDrawerOpen(false);
    releaseAbortList([]);
    await openPromise;

    expect(store.getState().drawerOpen).toBe(false);
    expect(backend.createCalls.length).toBe(createsBeforeAbort);

    // 3. Closing via toggleDrawerForRoot clears commandTargetRoot just like setDrawerOpen(false).
    backend.install();
    store.getState().setDrawerOpen(true);
    store.getState().setCommandTargetRoot(root);
    await store.getState().toggleDrawerForRoot(root);
    expect(store.getState().drawerOpen).toBe(false);
    expect(store.getState().commandTargetRoot).toBeNull();
  });

  test("adoptSession registers and focuses an existing session, opens drawer, and survives stale listTerminals", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore();
    const root = mainRootRef("ws-adopt", "AdoptRepo");
    let releaseSlowList!: (sessions: TerminalSessionInfo[]) => void;
    backend.install({
      listTerminals: () =>
        new Promise<TerminalSessionInfo[]>((resolve) => {
          releaseSlowList = resolve;
        }),
    });

    const syncPromise = store.getState().syncTerminalsForRoot(root);
    const adopted: TerminalSessionInfo = {
      terminalId: "term-setup-99",
      workspaceId: root.workspaceId,
      worktreePath: root.worktreePath,
      executionRootKey: root.rootKey,
      cwd: "/repo/adopt",
      shell: "/bin/sh",
      label: "Worktree Setup",
      status: "running",
      exitCode: null,
      exitSignal: null,
      pid: 4321,
      error: null,
      cols: 120,
      rows: 30,
      createdAt: 100,
      updatedAt: 100,
    };
    store.getState().adoptSession(root, adopted, { openDrawer: true });
    releaseSlowList([]);
    await syncPromise;

    expect(store.getState().drawerOpen).toBe(true);
    const slice = getExecutionRootTerminalState(
      store.getState().byRoot,
      root.rootKey,
    );
    expect(slice.tabs.map((tab) => tab.terminalId)).toEqual(["term-setup-99"]);
    expect(slice.activeTerminalId).toBe("term-setup-99");
  });

  test("closeTab removes UI tab optimistically before closeTerminal resolves and blocks stale sync resurrection", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore();
    const root = mainRootRef("ws-opt-close", "OptClose");

    const t1 = await store.getState().createTab(root);
    const t2 = await store.getState().createTab(root);
    if (!t1 || !t2) throw new Error("Expected 2 tabs");

    let releaseClose!: () => void;
    backend.install({
      closeTerminal: () =>
        new Promise<void>((resolve) => {
          releaseClose = resolve;
        }),
    });

    // Closing t2 removes it from UI IMMEDIATELY before backend `closeTerminal` resolves!
    const closePromise = store.getState().closeTab(root.rootKey, t2.terminalId);
    expect(
      getExecutionRootTerminalState(
        store.getState().byRoot,
        root.rootKey,
      ).tabs.map((t) => t.terminalId),
    ).toEqual([t1.terminalId]);

    // A concurrent `syncTerminalsForRoot` seeing t2 still on host MUST NOT resurrect t2 while closing.
    await store.getState().syncTerminalsForRoot(root);
    expect(
      getExecutionRootTerminalState(
        store.getState().byRoot,
        root.rootKey,
      ).tabs.map((t) => t.terminalId),
    ).toEqual([t1.terminalId]);

    // Settling the background reap completes cleanly.
    backend.sessions.delete(t2.terminalId);
    releaseClose();
    await closePromise;
    expect(
      getExecutionRootTerminalState(
        store.getState().byRoot,
        root.rootKey,
      ).tabs.map((t) => t.terminalId),
    ).toEqual([t1.terminalId]);
  });
});
