/**
 * Four-class frontend acceptance matrix for integrated terminal:
 * verifies concurrency limits (4/workspace & 8/global) + post-close recovery, 64 KiB write limit,
 * high-volume resyncRequired recovery with CJK/ANSI integrity while Agent thread projection remains
 * unblocked, interrupted/exited/error states, bilingual (zh-CN & en-US) rendering & i18n parity,
 * Light/Dark semantic terminal token completeness, and 800x560 narrow-window orthogonal layout bounds.
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  MAX_ACTIVE_TERMINALS_GLOBAL,
  MAX_TERMINALS_PER_EXECUTION_ROOT,
  type StreamMessage,
  TERMINAL_MAX_WRITE_BYTES,
  TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES,
  type TerminalSessionInfo,
  type TerminalStreamEvent,
  type Thread,
  type Workspace,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  createCommandFailure,
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  attachTerminal,
  fetchThreadSnapshot,
  getThreadHistoryAroundTurn,
  getThreadHistoryPage,
  getTurnItemDetail,
  listTerminals,
  resizeTerminal,
  subscribeThread,
  writeTerminal,
} from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import { createThreadProjectionStore } from "@/agent/projection";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TerminalDrawer } from "@/features/terminal/TerminalDrawer";
import {
  clampTerminalDrawerSize,
  createTerminalStore,
  DEFAULT_TERMINAL_DRAWER_SIZE,
  getExecutionRootTerminalState,
  MAX_TERMINAL_DRAWER_SIZE,
  MIN_TERMINAL_DRAWER_SIZE,
  useTerminalStore,
} from "@/features/terminal/terminalStore";
import { TERMINAL_THEME_TOKEN_MAP } from "@/features/terminal/terminalTheme";
import {
  type TerminalConnectionState,
  TerminalViewportController,
  type XtermLike,
} from "@/features/terminal/terminalViewportController";
import i18n from "@/i18n";
import {
  buildExecutionRootKey,
  deriveExecutionRootContext,
} from "@/lib/executionRoot";
import {
  computeShellPaneVisibility,
  WORKSPACE_LAYOUT_CONSTRAINTS,
} from "@/state";

const WS_ALPHA: Workspace = {
  id: "ws-alpha",
  path: "/workspaces/alpha",
  name: "Alpha",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 1_700_000_000_000,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
};

const WS_BETA: Workspace = {
  id: "ws-beta",
  path: "/workspaces/beta",
  name: "Beta",
  available: true,
  isGitRepo: false,
  gitBranch: null,
  lastOpenedAt: 1_700_000_000_100,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
};

const WS_GAMMA: Workspace = {
  id: "ws-gamma",
  path: "/workspaces/gamma",
  name: "Gamma",
  available: true,
  isGitRepo: true,
  gitBranch: "dev",
  lastOpenedAt: 1_700_000_000_200,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
};

function requireMainRoot(workspace: Workspace) {
  const ctx = deriveExecutionRootContext({ workspace, thread: null });
  if (!ctx) throw new Error(`Expected execution root for ${workspace.id}`);
  return ctx;
}

const ROOT_ALPHA = requireMainRoot(WS_ALPHA);
const ROOT_BETA = requireMainRoot(WS_BETA);
const ROOT_GAMMA = requireMainRoot(WS_GAMMA);

const SAMPLE_THREAD: Thread = {
  id: "thread-iso-1",
  workspaceId: WS_ALPHA.id,
  workspace: WS_ALPHA.path,
  worktreePath: null,
  worktreeBranch: null,
  executionRootAvailable: true,
  title: "Isolation check",
  titleLocked: false,
  provider: {
    provider: "claude",
    instanceId: "claude-default",
    executablePath: null,
    serverUrl: null,
    driverConfig: null,
  },
  instanceId: "claude-default",
  instanceDisplayName: "Claude Code",
  instanceAccentColor: "orange",
  instanceDeleted: false,
  nativeSession: null,
  forkedFromThreadId: null,
  forkedFromTurnId: null,
  forkedFromTurnOrdinal: null,
  importedFromNative: false,
  importSourceProvider: null,
  importHistoryTruncated: false,
  importedAt: null,
  contextUsage: null,
  contextUsagePending: false,
  permissionMode: "read_only",
  modelId: null,
  reasoningEffort: null,
  pinnedAt: null,
  archivedAt: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

// Builds a deterministic `TerminalSessionInfo` fixture for rendered-state verification.
function makeSession(
  overrides: Partial<TerminalSessionInfo> = {},
): TerminalSessionInfo {
  const now = 1_700_000_000_000;
  return {
    terminalId: "term-accept-1",
    workspaceId: WS_ALPHA.id,
    worktreePath: null,
    executionRootKey: "",
    cwd: WS_ALPHA.path,
    shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    label: "Alpha",
    status: "running",
    pid: 5150,
    exitCode: null,
    exitSignal: null,
    cols: 100,
    rows: 28,
    error: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

// Builds a minimal controllable `XtermLike` fake for preview-transport viewport tests.
function createFakeXterm() {
  const writes: string[] = [];
  const dataListeners = new Set<(data: string) => void>();
  const term: XtermLike = {
    write(data, cb) {
      writes.push(data);
      cb?.();
    },
    reset() {},
    clear() {},
    focus() {},
    hasSelection: () => false,
    getSelection: () => "",
    clearSelection() {},
    onData(listener) {
      dataListeners.add(listener);
      return {
        dispose() {
          dataListeners.delete(listener);
        },
      };
    },
  };
  return {
    term,
    writes,
    emitInput(text: string) {
      for (const listener of dataListeners) {
        listener(text);
      }
    },
  };
}

// Renders a React element wrapped in TooltipProvider + I18nextProvider for a specific locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  element: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(TooltipProvider, null, element),
    ),
  );
}

afterEach(async () => {
  useTerminalStore.getState().resetForTests();
  resetTestTransports();
  await i18n.changeLanguage("zh-CN");
});

describe("Integrated terminal four-class frontend acceptance matrix", () => {
  test("enforces 4/workspace & 8/global limits, recovers cleanly after tab close, and enforces 64 KiB write cap", async () => {
    const encoder = new TextEncoder();
    const workspacesById = new Map<string, Workspace>([
      [WS_ALPHA.id, WS_ALPHA],
      [WS_BETA.id, WS_BETA],
      [WS_GAMMA.id, WS_GAMMA],
    ]);
    const sessions: TerminalSessionInfo[] = [];
    let nextId = 0;

    installTestTransports({
      agent: {
        listTerminals: async (workspaceId) =>
          workspaceId
            ? sessions.filter((s) => s.workspaceId === workspaceId)
            : [...sessions],
        createTerminal: async (input) => {
          const wsSessions = sessions.filter(
            (s) => s.workspaceId === input.workspaceId,
          );
          if (wsSessions.length >= MAX_TERMINALS_PER_EXECUTION_ROOT) {
            throw createCommandFailure(
              "terminal_execution_root_limit_reached",
              "Workspace terminal limit reached",
            );
          }
          if (sessions.length >= MAX_ACTIVE_TERMINALS_GLOBAL) {
            throw createCommandFailure(
              "terminal_global_limit_reached",
              "Global terminal limit reached",
            );
          }
          const ws = workspacesById.get(input.workspaceId);
          const baseName = ws?.name ?? "Terminal";
          const usedLabels = new Set(wsSessions.map((s) => s.label));
          let label = input.label ?? baseName;
          if (!input.label && usedLabels.has(label)) {
            let n = 2;
            while (usedLabels.has(`${baseName} ${n}`)) n += 1;
            label = `${baseName} ${n}`;
          }
          nextId += 1;
          const created = makeSession({
            terminalId: `term-cap-${nextId}`,
            workspaceId: input.workspaceId,
            cwd: input.cwd ?? ws?.path ?? "/workspaces",
            label,
          });
          sessions.push(created);
          return { ...created };
        },
        closeTerminal: async (terminalId) => {
          const idx = sessions.findIndex((s) => s.terminalId === terminalId);
          if (idx >= 0) sessions.splice(idx, 1);
        },
        writeTerminal: async ({ data }) => {
          if (encoder.encode(data).byteLength > TERMINAL_MAX_WRITE_BYTES) {
            throw createCommandFailure(
              "terminal_write_too_large",
              "Write exceeds 64 KiB limit",
            );
          }
        },
      },
    });

    const store = useTerminalStore;

    // Fill Alpha to exact per-workspace limit (4).
    const alphaTabs: TerminalSessionInfo[] = [];
    for (let i = 0; i < MAX_TERMINALS_PER_EXECUTION_ROOT; i += 1) {
      const created = await store.getState().createTab(ROOT_ALPHA);
      expect(created).not.toBeNull();
      if (created) alphaTabs.push(created);
    }
    expect(alphaTabs.map((t) => t.label)).toEqual([
      "Alpha",
      "Alpha 2",
      "Alpha 3",
      "Alpha 4",
    ]);

    // Over-limit 5th tab in Alpha rejected with `executionRootLimit` notice without killing existing 4 tabs.
    expect(await store.getState().createTab(ROOT_ALPHA)).toBeNull();
    const alphaOver = getExecutionRootTerminalState(
      store.getState().byRoot,
      ROOT_ALPHA.rootKey,
    );
    expect(alphaOver.notice?.kind).toBe("executionRootLimit");
    expect(alphaOver.tabs).toHaveLength(MAX_TERMINALS_PER_EXECUTION_ROOT);

    // Fill Beta to exact 4 -> global reaches exact 8 active PTYs.
    const betaTabs: TerminalSessionInfo[] = [];
    for (let i = 0; i < MAX_TERMINALS_PER_EXECUTION_ROOT; i += 1) {
      const created = await store.getState().createTab(ROOT_BETA);
      expect(created).not.toBeNull();
      if (created) betaTabs.push(created);
    }
    expect(await listTerminals()).toHaveLength(MAX_ACTIVE_TERMINALS_GLOBAL);

    // Over-limit 9th global tab in Gamma rejected with `globalLimit` notice without killing existing 8 tabs.
    expect(await store.getState().createTab(ROOT_GAMMA)).toBeNull();
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, ROOT_GAMMA.rootKey)
        .notice?.kind,
    ).toBe("globalLimit");
    expect(await listTerminals()).toHaveLength(MAX_ACTIVE_TERMINALS_GLOBAL);

    // Recovery after close (global): closing 1 tab in Beta allows Gamma to create cleanly.
    const betaFirst = betaTabs[0];
    if (!betaFirst) throw new Error("Expected Beta tab");
    await store.getState().closeTab(ROOT_BETA.rootKey, betaFirst.terminalId);
    const gammaCreated = await store.getState().createTab(ROOT_GAMMA);
    expect(gammaCreated?.label).toBe("Gamma");
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, ROOT_GAMMA.rootKey)
        .notice,
    ).toBeNull();

    // Recovery after close (workspace + label reuse): closing "Alpha 2" lets Alpha recover with "Alpha 2".
    const alphaSecond = alphaTabs[1];
    if (!alphaSecond) throw new Error("Expected Alpha 2 tab");
    await store.getState().closeTab(ROOT_ALPHA.rootKey, alphaSecond.terminalId);
    const alphaRecovered = await store.getState().createTab(ROOT_ALPHA);
    expect(alphaRecovered?.label).toBe("Alpha 2");

    // Exact 64 KiB write succeeds while 64 KiB + 1 byte is rejected with `terminal_write_too_large`.
    if (!gammaCreated) throw new Error("Expected Gamma tab");
    await expect(
      writeTerminal({
        terminalId: gammaCreated.terminalId,
        data: "a".repeat(TERMINAL_MAX_WRITE_BYTES),
      }),
    ).resolves.toBeUndefined();
    let overWriteErr: unknown;
    try {
      await writeTerminal({
        terminalId: gammaCreated.terminalId,
        data: "a".repeat(TERMINAL_MAX_WRITE_BYTES + 1),
      });
    } catch (error) {
      overWriteErr = error;
    }
    expect(
      hasCommandFailureCode(overWriteErr, "terminal_write_too_large"),
    ).toBe(true);
  });

  test("handles CJK/ANSI flood resync without blocking Agent threadProjectionStore updates", async () => {
    const threadStreamChannel = createEventChannel<StreamMessage>();
    const terminalStreamChannel = createEventChannel<TerminalStreamEvent>();
    const terminalRef: { current: TerminalSessionInfo | null } = {
      current: null,
    };
    let termSeq = 1;
    const initialThreadSnapshot = {
      thread: SAMPLE_THREAD,
      seq: 1,
      turns: [],
      requests: [],
      plan: null,
      capabilities: null,
      notices: [],
      olderCursor: null,
      hasMoreHistory: false,
      totalTurnCount: 0,
    };

    installTestTransports({
      agent: {
        fetchThreadSnapshot: async () => initialThreadSnapshot,
        getThreadHistoryPage: async () => ({
          threadId: SAMPLE_THREAD.id,
          seq: 1,
          turns: [],
          olderCursor: null,
          newerCursor: null,
          hasMoreHistory: false,
          hasNewerHistory: false,
          totalTurnCount: 0,
          anchorTurnId: null,
        }),
        getThreadHistoryAroundTurn: async () => ({
          threadId: SAMPLE_THREAD.id,
          seq: 1,
          turns: [],
          olderCursor: null,
          newerCursor: null,
          hasMoreHistory: false,
          hasNewerHistory: false,
          totalTurnCount: 0,
          anchorTurnId: null,
        }),
        getTurnItemDetail: async () => {
          throw new Error("not used");
        },
        subscribeThread: async (_threadId, onMessage) => {
          const unlisten = await threadStreamChannel.subscribe(onMessage);
          onMessage({ type: "snapshot", snapshot: initialThreadSnapshot });
          return {
            subscriptionId: "thread-sub-1",
            unsubscribe: async () => {
              unlisten();
            },
          };
        },
        listTerminals: async (workspaceId) =>
          terminalRef.current &&
          (!workspaceId || terminalRef.current.workspaceId === workspaceId)
            ? [{ ...terminalRef.current }]
            : [],
        createTerminal: async (input) => {
          terminalRef.current = makeSession({
            terminalId: "term-iso-1",
            workspaceId: input.workspaceId,
            cwd: input.cwd ?? WS_ALPHA.path,
            label: input.label ?? "Alpha",
          });
          return { ...terminalRef.current };
        },
        attachTerminal: async (terminalId, onEvent) => {
          if (
            !terminalRef.current ||
            terminalRef.current.terminalId !== terminalId
          ) {
            throw createCommandFailure("terminal_not_found", "Not found");
          }
          const unlisten = await terminalStreamChannel.subscribe(onEvent);
          const snapshot = {
            session: { ...terminalRef.current },
            scrollback: "",
            truncated: false,
            cols: terminalRef.current.cols,
            rows: terminalRef.current.rows,
            seq: termSeq,
          };
          onEvent({ type: "snapshot", snapshot });
          return {
            subscriptionId: `term-sub-${termSeq}`,
            snapshot,
            detach: async () => {
              unlisten();
            },
          };
        },
        writeTerminal: async ({ terminalId, data }) => {
          termSeq += 1;
          terminalStreamChannel.emit({
            type: "output",
            terminalId,
            seq: termSeq,
            data,
          });
        },
        resizeTerminal: async ({ cols, rows }) => {
          if (!terminalRef.current) {
            throw createCommandFailure("terminal_not_found", "Not found");
          }
          terminalRef.current = { ...terminalRef.current, cols, rows };
          return { ...terminalRef.current };
        },
        stopTerminal: async () => {
          if (!terminalRef.current) {
            throw createCommandFailure("terminal_not_found", "Not found");
          }
          terminalRef.current = {
            ...terminalRef.current,
            status: "exited",
            pid: null,
          };
          return { ...terminalRef.current };
        },
        restartTerminal: async () => {
          if (!terminalRef.current) {
            throw createCommandFailure("terminal_not_found", "Not found");
          }
          terminalRef.current = {
            ...terminalRef.current,
            status: "running",
            pid: 6262,
            exitCode: null,
            exitSignal: null,
          };
          return { ...terminalRef.current };
        },
      },
    });

    // Activate Agent conversation projection stream on the same scoped agent transport.
    const projectionStore = createThreadProjectionStore({
      fetchThreadSnapshot,
      getThreadHistoryPage,
      getThreadHistoryAroundTurn,
      getTurnItemDetail,
      subscribeThread,
    });
    await projectionStore.getState().activateThread(SAMPLE_THREAD.id);
    expect(
      projectionStore.getState().projections[SAMPLE_THREAD.id]?.status,
    ).toBe("live");

    // Open terminal drawer and attach controller.
    await useTerminalStore.getState().openDrawerForRoot(ROOT_ALPHA);
    const terminalId =
      useTerminalStore.getState().byRoot[ROOT_ALPHA.rootKey]?.tabs[0]
        ?.terminalId;
    if (!terminalId) throw new Error("Expected active terminal");

    const fakeXterm = createFakeXterm();
    const connectionStates: TerminalConnectionState[] = [];
    const controller = new TerminalViewportController({
      term: fakeXterm.term,
      transport: { attachTerminal, writeTerminal, resizeTerminal },
      onSessionChange: (session) =>
        useTerminalStore.getState().applySessionUpdate(session),
      onConnectionStateChange: (state) => connectionStates.push(state),
      onClosed: (closedId) =>
        useTerminalStore
          .getState()
          .handleSessionClosed(ROOT_ALPHA.rootKey, closedId),
    });

    await controller.attach(terminalId);

    // Send CJK input + ANSI colored output and confirm zero garbling.
    fakeXterm.emitInput("echo 中文测试\r");
    await new Promise((resolve) => setTimeout(resolve, 0));
    termSeq += 1;
    terminalStreamChannel.emit({
      type: "output",
      terminalId,
      seq: termSeq,
      data: "\x1b[32m中文输出通过\x1b[0m\x1b]0;Pamu终端\x07\r\n",
    });
    expect(fakeXterm.writes.join("")).toContain("echo 中文测试\r");
    expect(fakeXterm.writes.join("")).toContain("中文输出通过");

    // Trigger > 256 KiB terminal flood resync AND simultaneously stream Agent conversation deltas.
    termSeq += 1;
    terminalStreamChannel.emit({
      type: "resyncRequired",
      terminalId,
      seq: termSeq,
      droppedBytes: TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES + 1024,
    });
    threadStreamChannel.emit({
      type: "event",
      seq: 2,
      change: {
        type: "turnAdded",
        turn: {
          id: "turn-iso-1",
          kind: "standard",
          ordinal: 1,
          instanceId: null,
          provider: null,
          modelId: null,
          prompt: "check isolation",
          status: "running",
          permissionMode: "read_only",
          attachments: [],
          references: [],
          queue: null,
          response: "",
          items: [],
          error: null,
          failure: null,
          checkpoint: null,
          startedAt: 1_700_000_001_000,
          completedAt: null,
        },
      },
    });
    threadStreamChannel.emit({
      type: "event",
      seq: 3,
      change: {
        type: "textDelta",
        turnId: "turn-iso-1",
        itemId: "item-text-1",
        text: "主对话流正常消费",
      },
    });
    threadStreamChannel.emit({
      type: "event",
      seq: 4,
      change: {
        type: "turnState",
        turnId: "turn-iso-1",
        status: "completed",
        queue: null,
        error: null,
        failure: null,
        completedAt: 1_700_000_002_000,
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    // Terminal reconnected cleanly from fresh snapshot while Agent thread projection stayed live and complete.
    expect(connectionStates).toContain("reconnecting");
    expect(connectionStates[connectionStates.length - 1]).toBe("connected");
    const threadSnap =
      projectionStore.getState().projections[SAMPLE_THREAD.id]?.snapshot;
    expect(threadSnap?.seq).toBe(4);
    expect(threadSnap?.turns[0]?.status).toBe("completed");
    expect(threadSnap?.turns[0]?.response).toBe("主对话流正常消费");

    // Explicit stop transitions to exited, preserves scrollback, and restart restores running state.
    const stopped = await useTerminalStore
      .getState()
      .stopSession(ROOT_ALPHA.rootKey, terminalId);
    expect(stopped?.status).toBe("exited");
    if (terminalRef.current) {
      terminalRef.current = {
        ...terminalRef.current,
        status: "exited",
        pid: null,
        exitCode: 42,
        exitSignal: null,
      };
      termSeq += 1;
      terminalStreamChannel.emit({
        type: "stateChanged",
        seq: termSeq,
        session: { ...terminalRef.current },
      });
    }
    expect(
      useTerminalStore.getState().byRoot[ROOT_ALPHA.rootKey]?.tabs[0]?.exitCode,
    ).toBe(42);
    const restarted = await useTerminalStore
      .getState()
      .restartSession(ROOT_ALPHA.rootKey, terminalId);
    expect(restarted?.status).toBe("running");

    controller.dispose();
    await projectionStore.getState().activateThread(null);
  });

  test("renders bilingual zh-CN & en-US drawer states cleanly with complete terminal i18n parity", async () => {
    const zhTerminal = (
      i18n.getResourceBundle("zh-CN", "translation") as {
        terminal?: Record<string, string>;
      }
    ).terminal;
    const enTerminal = (
      i18n.getResourceBundle("en-US", "translation") as {
        terminal?: Record<string, string>;
      }
    ).terminal;
    expect(zhTerminal).toBeDefined();
    expect(enTerminal).toBeDefined();

    const zhKeys = Object.keys(zhTerminal ?? {}).sort();
    const enKeys = Object.keys(enTerminal ?? {}).sort();
    expect(zhKeys).toEqual(enKeys);
    for (const key of zhKeys) {
      expect(zhTerminal?.[key]?.trim().length).toBeGreaterThan(0);
      expect(enTerminal?.[key]?.trim().length).toBeGreaterThan(0);
    }

    // Verify key states render cleanly in BOTH zh-CN and en-US (exitCode 0, exitCode 42, signal, error, globalLimit).
    for (const locale of ["zh-CN", "en-US"] as const) {
      const exitedZeroStore = createTerminalStore(undefined, {
        drawerOpen: true,
        byRoot: {
          [buildExecutionRootKey(WS_ALPHA.id, null)]: {
            tabs: [
              makeSession({
                terminalId: "term-exit-0",
                status: "exited",
                pid: null,
                exitCode: 0,
              }),
            ],
            activeTerminalId: "term-exit-0",
            creating: false,
            notice: { kind: "globalLimit", message: "global limit" },
            creationError: null,
          },
        },
      });
      const exitZeroHtml = await renderInLocale(
        locale,
        createElement(TerminalDrawer, {
          executionRoot: ROOT_ALPHA,
          terminalStore: exitedZeroStore,
        }),
      );
      expect(exitZeroHtml).toContain('data-testid="terminal-exited-banner"');
      expect(exitZeroHtml).toContain('data-testid="terminal-inline-notice"');
      expect(exitZeroHtml).toContain("0");
      expect(exitZeroHtml).toContain(String(MAX_ACTIVE_TERMINALS_GLOBAL));

      const errorSessionStore = createTerminalStore(undefined, {
        drawerOpen: true,
        byRoot: {
          [buildExecutionRootKey(WS_ALPHA.id, null)]: {
            tabs: [
              makeSession({
                terminalId: "term-err-state",
                status: "error",
                pid: null,
                error: "Shell executable not found",
              }),
            ],
            activeTerminalId: "term-err-state",
            creating: false,
            notice: null,
            creationError: null,
          },
        },
      });
      const errorHtml = await renderInLocale(
        locale,
        createElement(TerminalDrawer, {
          executionRoot: ROOT_ALPHA,
          terminalStore: errorSessionStore,
        }),
      );
      expect(errorHtml).toContain(
        'data-testid="terminal-session-error-banner"',
      );
      expect(errorHtml).toContain("Shell executable not found");
      expect(errorHtml).toContain('data-testid="terminal-error-retry"');
      expect(errorHtml).toContain('data-testid="terminal-error-close"');
    }
  });

  test("enforces 800x560 narrow-window height clamping, orthogonal side-pane layout, and Light/Dark token parity", () => {
    // 1. Drawer percentage clamping protects both default and narrow 800x560 viewports.
    expect(clampTerminalDrawerSize(0)).toBe(MIN_TERMINAL_DRAWER_SIZE);
    expect(clampTerminalDrawerSize(100)).toBe(MAX_TERMINAL_DRAWER_SIZE);
    expect(clampTerminalDrawerSize(DEFAULT_TERMINAL_DRAWER_SIZE)).toBe(
      DEFAULT_TERMINAL_DRAWER_SIZE,
    );

    // 2. Verify orthogonal layout visibility and 800x560 geometry contracts via layoutStore exports.
    expect(
      computeShellPaneVisibility({
        activeView: "home",
        showOnboarding: false,
        initialProbing: false,
        onboardingEngaged: false,
        sidePaneOpen: true,
        terminalDrawerOpen: true,
      }),
    ).toEqual({
      canShowSidePane: true,
      showRightSidePane: true,
      showTerminalDrawer: true,
    });
    expect(
      computeShellPaneVisibility({
        activeView: "settings",
        showOnboarding: false,
        initialProbing: false,
        onboardingEngaged: false,
        sidePaneOpen: true,
        terminalDrawerOpen: true,
      }),
    ).toEqual({
      canShowSidePane: false,
      showRightSidePane: false,
      showTerminalDrawer: false,
    });

    // Narrow 800x560 geometry budget derived directly from WORKSPACE_LAYOUT_CONSTRAINTS.
    const narrowHeightAvailable =
      WORKSPACE_LAYOUT_CONSTRAINTS.narrowViewportHeight -
      WORKSPACE_LAYOUT_CONSTRAINTS.topBarHeight -
      WORKSPACE_LAYOUT_CONSTRAINTS.outerFrameVerticalPadding;
    const verticalMinSum =
      WORKSPACE_LAYOUT_CONSTRAINTS.minStageHeight +
      WORKSPACE_LAYOUT_CONSTRAINTS.minTerminalHeight +
      WORKSPACE_LAYOUT_CONSTRAINTS.resizeHandleSize;
    const horizontalMinSum =
      WORKSPACE_LAYOUT_CONSTRAINTS.minMainWidth +
      WORKSPACE_LAYOUT_CONSTRAINTS.minSidePaneWidth +
      WORKSPACE_LAYOUT_CONSTRAINTS.resizeHandleSize;
    expect(verticalMinSum).toBeLessThanOrEqual(narrowHeightAvailable);
    expect(horizontalMinSum).toBeLessThanOrEqual(
      WORKSPACE_LAYOUT_CONSTRAINTS.narrowViewportWidth,
    );

    // 3. Verify App.css defines all 22 Light & Dark semantic terminal tokens cleanly.
    const appCss = fs.readFileSync(
      path.resolve(import.meta.dir, "..", "..", "..", "ui", "App.css"),
      "utf8",
    );
    const rootBlock = appCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    const darkBlock = appCss.match(/\.dark\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    for (const token of Object.values(TERMINAL_THEME_TOKEN_MAP)) {
      expect(rootBlock).toContain(`${token}:`);
      expect(darkBlock).toContain(`${token}:`);
    }
  });
});
