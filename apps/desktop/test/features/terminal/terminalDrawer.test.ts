/**
 * End-to-end UI rendering & preview-transport acceptance tests for integrated terminal drawer:
 * verifies TitleBar terminal toggle, TerminalDrawer empty-workspace / running / concurrency-limit /
 * exited-with-exitCode / start-failure states, and live integration against preview terminal transport.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type {
  HostPlatform,
  TerminalSessionInfo,
  TerminalStreamEvent,
  Workspace,
} from "@pamu/contracts";
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  createCommandFailure,
  createEventChannel,
  installTestTransports,
} from "#test/support/transportHarness";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TitleBar } from "@/features/shell/titlebar/TitleBar";
import {
  focusTerminalTabBarControl,
  TerminalDrawer,
} from "@/features/terminal/TerminalDrawer";
import { TerminalViewportHints } from "@/features/terminal/TerminalViewport";
import {
  attachTerminalKeyboardPolicy,
  type TerminalHostBindings,
  terminalHostRegistry,
} from "@/features/terminal/terminalHostRegistry";
import {
  createTerminalStore,
  useTerminalStore,
} from "@/features/terminal/terminalStore";
import {
  type TerminalConnectionState,
  TerminalViewportController,
  type XtermLike,
} from "@/features/terminal/terminalViewportController";
import i18n from "@/i18n";
import { deriveExecutionRootContext } from "@/lib/executionRoot";
import { useDialogStore } from "@/state";

const SAMPLE_WORKSPACE: Workspace = {
  id: "ws-pamu",
  path: "/workspaces/pamu",
  name: "Pamu",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 1_700_000_000_000,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
  autoRunWorktreeSetup: false,
};

const SAMPLE_ROOT = (() => {
  const ctx = deriveExecutionRootContext({
    workspace: SAMPLE_WORKSPACE,
    thread: null,
  });
  if (!ctx) throw new Error("Expected execution root for sample workspace");
  return ctx;
})();

// Builds a minimal TerminalSessionInfo fixture for static markup verification.
function makeSession(
  overrides: Partial<TerminalSessionInfo> = {},
): TerminalSessionInfo {
  const now = 1_700_000_000_000;
  return {
    terminalId: "term-ui-1",
    workspaceId: SAMPLE_WORKSPACE.id,
    worktreePath: null,
    executionRootKey: "",
    cwd: SAMPLE_WORKSPACE.path,
    shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    label: "Pamu",
    status: "running",
    pid: 1234,
    exitCode: null,
    exitSignal: null,
    cols: 80,
    rows: 24,
    error: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

// Wraps a rendered element inside TooltipProvider for static HTML inspection.
function renderMarkup(element: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(createElement(TooltipProvider, null, element));
}

afterEach(() => {
  resetAppStateForTests();
});

describe("TitleBar & TerminalDrawer rendered states", () => {
  test("renders TitleBar terminal toggle button beside the right side-pane toggle with accurate pressed state", () => {
    const closedHtml = renderMarkup(
      createElement(TitleBar, {
        showSidePaneToggle: true,
        showTerminalToggle: true,
        terminalOpen: false,
        onToggleTerminal: () => {},
      }),
    );
    expect(closedHtml).toContain('data-testid="titlebar-toggle-terminal"');
    expect(closedHtml).toContain('aria-pressed="false"');
    expect(closedHtml).toContain('data-testid="titlebar-toggle-side-pane"');
    expect(closedHtml.indexOf("titlebar-toggle-terminal")).toBeLessThan(
      closedHtml.indexOf("titlebar-toggle-side-pane"),
    );

    const openHtml = renderMarkup(
      createElement(TitleBar, {
        showSidePaneToggle: true,
        showTerminalToggle: true,
        terminalOpen: true,
        onToggleTerminal: () => {},
      }),
    );
    expect(openHtml).toContain('data-testid="titlebar-toggle-terminal"');
    expect(openHtml).toContain('aria-pressed="true"');
  });

  test("renders empty-workspace state when no workspace is selected", () => {
    const html = renderMarkup(
      createElement(TerminalDrawer, { executionRoot: null }),
    );
    expect(html).toContain('data-testid="terminal-drawer"');
    expect(html).toContain('data-testid="terminal-empty-workspace"');
    expect(html).not.toContain('data-testid="terminal-new-tab"');
  });

  test("renders active running tab with shell basename, Stop action, and inline concurrency-limit notice without dropping tabs", () => {
    const tabs = Array.from({ length: 4 }, (_, idx) =>
      makeSession({
        terminalId: `term-${idx + 1}`,
        label: idx === 0 ? "Pamu" : `Pamu ${idx + 1}`,
      }),
    );
    const store = createTerminalStore({
      drawerOpen: true,
      byRoot: {
        [SAMPLE_ROOT.rootKey]: {
          tabs,
          activeTerminalId: "term-2",
          creating: false,
          notice: {
            kind: "globalLimit",
            message: "limit reached",
          },
          creationError: null,
        },
      },
    });

    const html = renderMarkup(
      createElement(TerminalDrawer, {
        executionRoot: SAMPLE_ROOT,
        terminalStore: store,
      }),
    );
    expect(html).toContain('data-testid="terminal-tab-term-1"');
    expect(html).toContain('data-testid="terminal-tab-term-4"');
    expect(html).toContain('data-testid="terminal-inline-notice"');
    expect(html).toContain('data-testid="terminal-shell-name"');
    expect(html).toContain(">pwsh<");
    expect(html).toContain('data-testid="terminal-stop-button"');
    expect(html).toContain('data-testid="terminal-xterm-host"');
  });

  test("renders exited status with exact exitCode, Restart/Clear/Close controls, and preserves viewport host", () => {
    const store = createTerminalStore({
      drawerOpen: true,
      byRoot: {
        [SAMPLE_ROOT.rootKey]: {
          tabs: [
            makeSession({
              terminalId: "term-exited",
              status: "exited",
              pid: null,
              exitCode: 42,
            }),
          ],
          activeTerminalId: "term-exited",
          creating: false,
          notice: null,
          creationError: null,
        },
      },
    });

    const html = renderMarkup(
      createElement(TerminalDrawer, {
        executionRoot: SAMPLE_ROOT,
        terminalStore: store,
      }),
    );
    expect(html).toContain('data-testid="terminal-xterm-host"');
    expect(html).toContain('data-testid="terminal-exited-banner"');
    expect(html).toContain("42");
    expect(html).toContain('data-testid="terminal-exited-restart"');
    expect(html).toContain('data-testid="terminal-exited-clear"');
    expect(html).toContain('data-testid="terminal-exited-close"');
    expect(html).not.toContain('data-testid="terminal-stop-button"');
  });

  test("renders start-failure creation error with actionable message and retry entry", () => {
    const store = createTerminalStore({
      drawerOpen: true,
      byRoot: {
        [SAMPLE_ROOT.rootKey]: {
          tabs: [],
          activeTerminalId: null,
          creating: false,
          notice: null,
          creationError: "工作区目录不存在或不可访问",
        },
      },
    });

    const html = renderMarkup(
      createElement(TerminalDrawer, {
        executionRoot: SAMPLE_ROOT,
        terminalStore: store,
      }),
    );
    expect(html).toContain('data-testid="terminal-creation-error"');
    expect(html).toContain("工作区目录不存在或不可访问");
    expect(html).toContain('data-testid="terminal-retry-start"');
  });

  test("renders write-too-large notice, retryable create-error notice with existing tabs, and non-nested accessible tab buttons", () => {
    const store = createTerminalStore({
      drawerOpen: true,
      byRoot: {
        [SAMPLE_ROOT.rootKey]: {
          tabs: [makeSession({ terminalId: "term-1", label: "Pamu" })],
          activeTerminalId: "term-1",
          creating: false,
          notice: {
            kind: "writeTooLarge",
            message: "too large",
          },
          creationError: null,
        },
      },
    });

    const writeTooLargeHtml = renderMarkup(
      createElement(TerminalDrawer, {
        executionRoot: SAMPLE_ROOT,
        terminalStore: store,
      }),
    );
    expect(writeTooLargeHtml).toContain('data-testid="terminal-inline-notice"');
    expect(writeTooLargeHtml).toContain("64 KB");
    // Tab select `<button role="tab">` and close `<button>` must be siblings, never nested.
    const tabButtonMatch = writeTooLargeHtml.match(
      /<button[^>]*role="tab"[^>]*>[\s\S]*?<\/button>/,
    );
    expect(tabButtonMatch).not.toBeNull();
    expect(tabButtonMatch?.[0].slice(1)).not.toContain("<button");

    const retryableStore = createTerminalStore({
      drawerOpen: true,
      byRoot: {
        [SAMPLE_ROOT.rootKey]: {
          tabs: [makeSession({ terminalId: "term-1", label: "Pamu" })],
          activeTerminalId: "term-1",
          creating: false,
          notice: {
            kind: "error",
            message: "shell spawn failed",
            retryable: true,
          },
          creationError: null,
        },
      },
    });

    const retryableHtml = renderMarkup(
      createElement(TerminalDrawer, {
        executionRoot: SAMPLE_ROOT,
        terminalStore: retryableStore,
      }),
    );
    expect(retryableHtml).toContain('data-testid="terminal-inline-notice"');
    expect(retryableHtml).toContain("shell spawn failed");
    expect(retryableHtml).toContain('data-testid="terminal-notice-retry"');
  });

  test("renders accessible focus-escape hint on terminal focus and moves focus to TerminalTabBar on Shift+Escape", async () => {
    const store = createTerminalStore({
      drawerOpen: true,
      byRoot: {
        [SAMPLE_ROOT.rootKey]: {
          tabs: [makeSession({ terminalId: "term-1", label: "Pamu" })],
          activeTerminalId: "term-1",
          creating: false,
          notice: null,
          creationError: null,
        },
      },
    });

    await i18n.changeLanguage("en-US");
    const unfocusedDrawerHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          TooltipProvider,
          null,
          createElement(TerminalDrawer, {
            executionRoot: SAMPLE_ROOT,
            terminalStore: store,
          }),
        ),
      ),
    );
    // Screen-reader description is present for aria-describedby while the visual pill stays hidden until focused.
    expect(unfocusedDrawerHtml).toContain("Press Shift+Esc to leave terminal");
    expect(unfocusedDrawerHtml).not.toContain(
      'data-testid="terminal-focus-escape-hint"',
    );

    const focusedHintsHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(TerminalViewportHints, {
          platform: "windows",
          hoveringPathLink: false,
          terminalFocused: true,
          escapeHintId: "term-escape-hint",
        }),
      ),
    );
    expect(focusedHintsHtml).toContain('id="term-escape-hint"');
    expect(focusedHintsHtml).toContain(
      'data-testid="terminal-focus-escape-hint"',
    );
    expect(focusedHintsHtml).toContain("Press Shift+Esc to leave terminal");

    await i18n.changeLanguage("zh-CN");
    const focusedHintsZhHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(TerminalViewportHints, {
          platform: "windows",
          hoveringPathLink: false,
          terminalFocused: true,
          escapeHintId: "term-escape-hint-zh",
        }),
      ),
    );
    expect(focusedHintsZhHtml).toContain("按 Shift+Esc 退出终端焦点");

    const disabledEscapeHintsHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(TerminalViewportHints, {
          platform: "windows",
          hoveringPathLink: false,
          terminalFocused: true,
          escapeHintId: "term-escape-hint-off",
          showEscapeHint: false,
        }),
      ),
    );
    expect(disabledEscapeHintsHtml).not.toContain("term-escape-hint-off");
    expect(disabledEscapeHintsHtml).not.toContain(
      'data-testid="terminal-focus-escape-hint"',
    );

    // Verify Shift+Escape blurs xterm, prevents default, and focuses the active tab (with collapse-button fallback).
    const keyHandlerBox: {
      current: ((event: KeyboardEvent) => boolean) | null;
    } = { current: null };
    let blurCount = 0;
    let activeTabFocusCount = 0;
    let collapseButtonFocusCount = 0;
    let activeTabAvailable = true;

    const fakeDrawerEl = {
      querySelector(selector: string) {
        if (selector === '[role="tab"][aria-selected="true"]') {
          return activeTabAvailable
            ? {
                focus() {
                  activeTabFocusCount += 1;
                },
              }
            : null;
        }
        if (selector === '[data-testid="terminal-collapse-drawer"]') {
          return {
            focus() {
              collapseButtonFocusCount += 1;
            },
          };
        }
        return null;
      },
    } as unknown as HTMLElement;

    const platformRef: { current: HostPlatform } = { current: "windows" };
    attachTerminalKeyboardPolicy(
      {
        attachCustomKeyEventHandler(handler) {
          keyHandlerBox.current = handler;
        },
        hasSelection: () => false,
        getSelection: () => "",
        clearSelection: () => {},
        paste: () => {},
        blur() {
          blurCount += 1;
        },
      },
      platformRef,
      {
        onOpenFind: () => {},
        onEscapeFocus: () => {
          focusTerminalTabBarControl(fakeDrawerEl);
        },
      },
    );

    const handleKey = keyHandlerBox.current;
    if (!handleKey) throw new Error("Expected custom key handler to attach");
    let prevented = false;
    let stopped = false;
    const shiftEscEvent = {
      type: "keydown",
      key: "Escape",
      shiftKey: true,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      isComposing: false,
      keyCode: 27,
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    } as unknown as KeyboardEvent;

    const allowed = handleKey(shiftEscEvent);
    expect(allowed).toBe(false);
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);
    expect(blurCount).toBe(1);
    expect(activeTabFocusCount).toBe(1);
    expect(collapseButtonFocusCount).toBe(0);

    // Fallback to collapse drawer button when no selected tab element is present.
    activeTabAvailable = false;
    handleKey(shiftEscEvent);
    expect(blurCount).toBe(2);
    expect(collapseButtonFocusCount).toBe(1);
  });

  test("attachTerminalKeyboardPolicy blocks Shift+Escape in a modal by default and allows opt-in modal focus escape with stopPropagation", () => {
    const scopeId = "test-setup-terminal-modal";
    useDialogStore.getState().enterModalScope(scopeId);
    try {
      const drawerHandlerBox: {
        current: ((e: KeyboardEvent) => boolean) | null;
      } = { current: null };
      let drawerBlurs = 0;
      let drawerEscapes = 0;
      const platformRef: { current: HostPlatform } = { current: "macos" };

      attachTerminalKeyboardPolicy(
        {
          attachCustomKeyEventHandler(handler) {
            drawerHandlerBox.current = handler;
          },
          hasSelection: () => false,
          getSelection: () => "",
          clearSelection: () => {},
          paste: () => {},
          blur() {
            drawerBlurs += 1;
          },
        },
        platformRef,
        {
          onOpenFind: () => {},
          onEscapeFocus: () => {
            drawerEscapes += 1;
          },
        },
      );

      let drawerPrevented = false;
      let drawerStopped = false;
      const drawerAllowed = drawerHandlerBox.current?.({
        type: "keydown",
        key: "Escape",
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 27,
        preventDefault() {
          drawerPrevented = true;
        },
        stopPropagation() {
          drawerStopped = true;
        },
      } as unknown as KeyboardEvent);

      expect(drawerAllowed).toBe(true);
      expect(drawerPrevented).toBe(false);
      expect(drawerStopped).toBe(false);
      expect(drawerBlurs).toBe(0);
      expect(drawerEscapes).toBe(0);

      const modalHandlerBox: {
        current: ((e: KeyboardEvent) => boolean) | null;
      } = { current: null };
      let modalBlurs = 0;
      let modalEscapes = 0;

      attachTerminalKeyboardPolicy(
        {
          attachCustomKeyEventHandler(handler) {
            modalHandlerBox.current = handler;
          },
          hasSelection: () => false,
          getSelection: () => "",
          clearSelection: () => {},
          paste: () => {},
          blur() {
            modalBlurs += 1;
          },
        },
        platformRef,
        {
          onOpenFind: () => {},
          onEscapeFocus: () => {
            modalEscapes += 1;
          },
          allowEscapeFocusInModalRef: { current: true },
        },
      );

      let modalPrevented = false;
      let modalStopped = false;
      const modalAllowed = modalHandlerBox.current?.({
        type: "keydown",
        key: "Escape",
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 27,
        preventDefault() {
          modalPrevented = true;
        },
        stopPropagation() {
          modalStopped = true;
        },
      } as unknown as KeyboardEvent);

      expect(modalAllowed).toBe(false);
      expect(modalPrevented).toBe(true);
      expect(modalStopped).toBe(true);
      expect(modalBlurs).toBe(1);
      expect(modalEscapes).toBe(1);
    } finally {
      useDialogStore.getState().leaveModalScope(scopeId);
    }
  });
});

describe("scripted transport end-to-end terminal store + viewport controller flow", () => {
  test("creates, attaches, streams output, handles resyncRequired, exits with exitCode, restarts, and closes via agent transport", async () => {
    const sessionRef: { current: TerminalSessionInfo | null } = {
      current: null,
    };
    const streamChannel = createEventChannel<TerminalStreamEvent>();
    let seq = 1;

    installTestTransports({
      agent: {
        listTerminals: async (workspaceId) =>
          sessionRef.current &&
          (!workspaceId || sessionRef.current.workspaceId === workspaceId)
            ? [{ ...sessionRef.current }]
            : [],
        createTerminal: async (input) => {
          sessionRef.current = makeSession({
            terminalId: "term-live-1",
            workspaceId: input.workspaceId,
            cwd: input.cwd ?? SAMPLE_WORKSPACE.path,
            label: input.label ?? "Pamu",
            cols: input.cols ?? 80,
            rows: input.rows ?? 24,
          });
          return { ...sessionRef.current };
        },
        attachTerminal: async (terminalId, onEvent) => {
          if (
            !sessionRef.current ||
            sessionRef.current.terminalId !== terminalId
          ) {
            throw createCommandFailure("terminal_not_found", "Not found");
          }
          const unlisten = await streamChannel.subscribe(onEvent);
          const snapshot = {
            session: { ...sessionRef.current },
            scrollback: "",
            truncated: false,
            cols: sessionRef.current.cols,
            rows: sessionRef.current.rows,
            seq,
          };
          onEvent({ type: "snapshot", snapshot });
          return {
            subscriptionId: `sub-${seq}`,
            snapshot,
            detach: async () => {
              unlisten();
            },
          };
        },
        writeTerminal: async () => {},
        resizeTerminal: async ({ cols, rows }) => {
          if (!sessionRef.current) {
            throw createCommandFailure("terminal_not_found", "Not found");
          }
          sessionRef.current = { ...sessionRef.current, cols, rows };
          return { ...sessionRef.current };
        },
        restartTerminal: async () => {
          if (!sessionRef.current) {
            throw createCommandFailure("terminal_not_found", "Not found");
          }
          sessionRef.current = {
            ...sessionRef.current,
            status: "running",
            pid: 5678,
            exitCode: null,
            exitSignal: null,
          };
          return { ...sessionRef.current };
        },
        closeTerminal: async () => {
          sessionRef.current = null;
        },
      },
    });

    await useTerminalStore.getState().openDrawerForRoot(SAMPLE_ROOT);

    const slice = useTerminalStore.getState().byRoot[SAMPLE_ROOT.rootKey];
    expect(slice?.tabs).toHaveLength(1);
    const terminalId = slice?.tabs[0]?.terminalId;
    if (!terminalId) throw new Error("Expected terminalId");

    const writes: string[] = [];
    const connectionStates: TerminalConnectionState[] = [];
    const fakeTerm: XtermLike = {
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
      onData: () => ({ dispose() {} }),
    };

    const controller = new TerminalViewportController({
      term: fakeTerm,
      onSessionChange: (session) =>
        useTerminalStore.getState().applySessionUpdate(session),
      onConnectionStateChange: (state) => connectionStates.push(state),
      onClosed: (closedId) =>
        useTerminalStore
          .getState()
          .handleSessionClosed(closedId, SAMPLE_ROOT.rootKey),
    });

    await controller.attach(terminalId);
    seq += 1;
    streamChannel.emit({
      type: "output",
      terminalId,
      seq,
      data: "hello preview\r\n",
    });
    expect(writes).toContain("hello preview\r\n");

    seq += 1;
    streamChannel.emit({
      type: "resyncRequired",
      terminalId,
      seq,
      droppedBytes: 262_144,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(connectionStates).toContain("reconnecting");
    expect(connectionStates[connectionStates.length - 1]).toBe("connected");

    if (sessionRef.current) {
      sessionRef.current = {
        ...sessionRef.current,
        status: "exited",
        pid: null,
        exitCode: 137,
        exitSignal: null,
      };
      seq += 1;
      streamChannel.emit({
        type: "stateChanged",
        seq,
        session: { ...sessionRef.current },
      });
    }
    expect(
      useTerminalStore.getState().byRoot[SAMPLE_ROOT.rootKey]?.tabs[0]?.status,
    ).toBe("exited");
    expect(
      useTerminalStore.getState().byRoot[SAMPLE_ROOT.rootKey]?.tabs[0]
        ?.exitCode,
    ).toBe(137);

    // Restart transitions back to running in place.
    const restarted = await useTerminalStore
      .getState()
      .restartSession(SAMPLE_ROOT.rootKey, terminalId);
    expect(restarted?.status).toBe("running");
    expect(restarted?.exitCode).toBeNull();

    // Closing the last tab terminates PTY, collapses the drawer, and reclaims the idle root slice.
    await useTerminalStore.getState().closeTab(SAMPLE_ROOT.rootKey, terminalId);
    expect(useTerminalStore.getState().drawerOpen).toBe(false);
    expect(
      useTerminalStore.getState().byRoot[SAMPLE_ROOT.rootKey],
    ).toBeUndefined();

    controller.dispose();
  });

  test("pruneExecutionRoot invalidates an in-flight syncTerminalsForRoot response without retaining slice state", async () => {
    let releaseList!: (sessions: TerminalSessionInfo[]) => void;
    installTestTransports({
      agent: {
        listTerminals: () =>
          new Promise<TerminalSessionInfo[]>((resolve) => {
            releaseList = resolve;
          }),
      },
    });

    const syncPromise = useTerminalStore
      .getState()
      .syncTerminalsForRoot(SAMPLE_ROOT);
    await Promise.resolve();
    useTerminalStore.getState().pruneExecutionRoot(SAMPLE_ROOT.rootKey);

    releaseList([makeSession({ terminalId: "late-term-after-prune" })]);
    const synced = await syncPromise;
    expect(synced).toEqual([]);
    expect(
      useTerminalStore.getState().byRoot[SAMPLE_ROOT.rootKey],
    ).toBeUndefined();
  });

  test("preserves activeRootKeyRef for handleClosed under React.StrictMode and clears it on real unmount", async () => {
    const originalWindow = globalThis.window;
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalElement = (globalThis as { Element?: unknown }).Element;
    const originalHTMLElement = (globalThis as { HTMLElement?: unknown })
      .HTMLElement;
    const originalNode = (globalThis as { Node?: unknown }).Node;
    const prevAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;

    class FakeHTMLElement {}
    const ownerDocument = {
      nodeType: 9,
      defaultView: null as unknown,
      createElement(tag: string) {
        return createFakeDomNode(tag);
      },
      createElementNS(_ns: string, tag: string) {
        return createFakeDomNode(tag);
      },
      createTextNode(text: string) {
        return {
          nodeType: 3,
          nodeName: "#text",
          nodeValue: text,
          textContent: text,
          ownerDocument,
          parentNode: null,
        };
      },
      addEventListener() {},
      removeEventListener() {},
    };
    function createFakeDomNode(tag: string): HTMLElement {
      const children: unknown[] = [];
      const attrs = new Map<string, string>();
      const node = Object.assign(new FakeHTMLElement(), {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        nodeName: tag.toUpperCase(),
        namespaceURI: "http://www.w3.org/1999/xhtml",
        ownerDocument,
        childNodes: children,
        get firstChild() {
          return children[0] ?? null;
        },
        get lastChild() {
          return children[children.length - 1] ?? null;
        },
        style: {},
        setAttribute(k: string, v: string) {
          attrs.set(k, v);
        },
        removeAttribute(k: string) {
          attrs.delete(k);
        },
        getAttribute(k: string) {
          return attrs.get(k) ?? null;
        },
        appendChild(child: unknown) {
          children.push(child);
          return child;
        },
        removeChild(child: unknown) {
          const idx = children.indexOf(child);
          if (idx >= 0) children.splice(idx, 1);
          return child;
        },
        insertBefore(child: unknown, before: unknown) {
          const idx = children.indexOf(before);
          if (idx >= 0) children.splice(idx, 0, child);
          else children.push(child);
          return child;
        },
        addEventListener() {},
        removeEventListener() {},
        focus() {},
        querySelector() {
          return null;
        },
      });
      return node as unknown as HTMLElement;
    }

    const memoryStorage = new Map<string, string>();
    const fakeWindow = {
      document: ownerDocument,
      localStorage: {
        getItem: (key: string) => memoryStorage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          memoryStorage.set(key, value);
        },
        removeItem: (key: string) => {
          memoryStorage.delete(key);
        },
      },
      addEventListener() {},
      removeEventListener() {},
      Node: FakeHTMLElement,
      Element: FakeHTMLElement,
      HTMLElement: FakeHTMLElement,
      HTMLIFrameElement: class FakeIFrame {},
      navigator: { userAgent: "bun-test" },
    };
    ownerDocument.defaultView = fakeWindow;

    let latestBindings: TerminalHostBindings | null = null;
    const acquireSpy = spyOn(
      terminalHostRegistry,
      "acquire",
    ).mockImplementation((_id, slot, bindings) => {
      latestBindings = bindings;
      const stub: unknown = {
        reused: false,
        hostEl: slot,
        term: { textarea: null, focus() {} },
        searchAddon: null,
        controller: {
          flushFit() {},
          setResizeThrottling() {},
        },
        dispose() {},
      };
      return stub as ReturnType<typeof terminalHostRegistry.acquire>;
    });
    const stashSpy = spyOn(terminalHostRegistry, "stash").mockImplementation(
      () => {},
    );
    const disposeSpy = spyOn(
      terminalHostRegistry,
      "dispose",
    ).mockImplementation(() => {});
    const updateBindingsSpy = spyOn(
      terminalHostRegistry,
      "updateBindings",
    ).mockImplementation(() => {});

    try {
      Object.defineProperty(globalThis, "window", {
        value: fakeWindow,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "document", {
        value: ownerDocument,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "Node", {
        value: FakeHTMLElement,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "Element", {
        value: FakeHTMLElement,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "HTMLElement", {
        value: FakeHTMLElement,
        configurable: true,
        writable: true,
      });
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = true;

      const session = makeSession({ terminalId: "term-strict-1" });
      installTestTransports({
        agent: {
          listTerminals: async () => [session],
        },
      });
      const store = createTerminalStore({
        drawerOpen: true,
        byRoot: {
          [SAMPLE_ROOT.rootKey]: {
            tabs: [session],
            activeTerminalId: session.terminalId,
            splitLayout: null,
            creating: false,
            creationError: null,
            notice: null,
          },
        },
      });

      const closedCalls: Array<{
        terminalId: string;
        activeRootKey: string | null | undefined;
      }> = [];
      const originalHandleClosed = store.getState().handleSessionClosed;
      store.setState({
        handleSessionClosed: (terminalId, activeRootKey) => {
          closedCalls.push({ terminalId, activeRootKey });
          originalHandleClosed(terminalId, activeRootKey);
        },
      });

      const root = createRoot(createFakeDomNode("div"));
      await act(async () => {
        root.render(
          createElement(
            StrictMode,
            null,
            createElement(
              I18nextProvider,
              { i18n },
              createElement(
                TooltipProvider,
                null,
                createElement(TerminalDrawer, {
                  executionRoot: SAMPLE_ROOT,
                  terminalStore: store,
                }),
              ),
            ),
          ),
        );
      });

      if (!latestBindings) {
        throw new Error(
          "Expected terminalHostRegistry.acquire to capture bindings",
        );
      }
      const onClosed = (latestBindings as TerminalHostBindings).callbacksRef
        .current.onClosed;

      // Under StrictMode double-invoke, activeRootKeyRef must still hold SAMPLE_ROOT.rootKey.
      await act(async () => {
        onClosed(session.terminalId);
      });
      expect(closedCalls).toEqual([
        { terminalId: session.terminalId, activeRootKey: SAMPLE_ROOT.rootKey },
      ]);
      expect(store.getState().drawerOpen).toBe(false);

      // After real unmount, cleanup must clear activeRootKeyRef to null.
      await act(async () => {
        root.unmount();
      });
      onClosed("term-after-unmount");
      expect(closedCalls[1]).toEqual({
        terminalId: "term-after-unmount",
        activeRootKey: null,
      });
    } finally {
      acquireSpy.mockRestore();
      stashSpy.mockRestore();
      disposeSpy.mockRestore();
      updateBindingsSpy.mockRestore();
      const restoreGlobal = (key: string, prev: unknown) => {
        if (prev === undefined) {
          Reflect.deleteProperty(globalThis, key);
        } else {
          Object.defineProperty(globalThis, key, {
            value: prev,
            configurable: true,
            writable: true,
          });
        }
      };
      restoreGlobal("window", originalWindow);
      restoreGlobal("document", originalDocument);
      restoreGlobal("Node", originalNode);
      restoreGlobal("Element", originalElement);
      restoreGlobal("HTMLElement", originalHTMLElement);
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = prevAct;
    }
  });
});
