/**
 * Comprehensive verification suite for integrated terminal collaboration enhancements:
 * official Unicode 11 & Search addons, IME/priority-safe Mod+F search bar,
 * workspace-bounded `:line:col` / `(line,col)` / Python traceback file link parsing & LRU validation,
 * normalized selection quoting via `useWorkbenchSyncStore`, horizontal/vertical split panes,
 * and unified execution-root concurrency cap terminology.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  MAX_ACTIVE_TERMINALS_GLOBAL,
  type TerminalSessionInfo,
  type WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import type { IBufferCell, IBufferLine } from "@xterm/xterm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import { CommandFailure } from "@/agent/errors";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  createTerminalStore,
  evaluateTerminalKeyEvent,
  getExecutionRootTerminalState,
  getVisibleTerminalPanes,
  openTerminalWebLink,
  readTerminalSearchDecorations,
  TerminalDrawer,
} from "@/features/terminal";
import {
  activateTerminalWorkspacePathLink,
  collectLogicalWrappedLine,
  createTerminalPathValidator,
  formatTerminalBufferTailQuote,
  formatTerminalSelectionQuote,
  isValidTerminalSearchRegex,
  MAX_TERMINAL_LINK_CACHE_ENTRIES,
  MAX_TERMINAL_QUOTE_CHARS,
  mapStringSpanToBufferCols,
  mapWrappedSpanToBufferRange,
  parseTerminalPathCandidates,
  quoteTerminalBufferTailToComposer,
  quoteTerminalSelectionToComposer,
  readTerminalBufferTail,
  type TerminalBufferLike,
  TerminalSearchBar,
} from "@/features/terminal/collaboration";
import i18n from "@/i18n";
import {
  buildExecutionRootKey,
  type ExecutionRootContext,
} from "@/lib/executionRoot";
import { useDraftStore, useLayoutStore, useWorkbenchSyncStore } from "@/state";

const NOOP = () => {};

// Creates a synthetic KeyboardEvent-like object compatible with Bun's headless DOM test environment.
function makeKeyEvent(
  overrides: Partial<KeyboardEvent> & { key: string },
): KeyboardEvent {
  return {
    type: "keydown",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    preventDefault: NOOP,
    ...overrides,
  } as unknown as KeyboardEvent;
}

// Builds a fake ExecutionRootContext for link parsing and split-pane tests.
function makeRoot(
  workspaceId = "ws-term",
  executionPath = "D:\\Project\\Pamu",
  worktreePath: string | null = null,
): ExecutionRootContext {
  const rootKey = buildExecutionRootKey(workspaceId, worktreePath);
  return {
    workspaceId,
    workspaceName: "pamu",
    workspacePath: executionPath,
    worktreePath,
    executionPath,
    rootKey,
    executionRootKey: worktreePath ? `wt:${worktreePath}` : "main",
    isWorktree: worktreePath !== null,
    workspaceAvailable: true,
    available: true,
    isGitRepo: true,
    gitBranch: "main",
  };
}

// Builds one synthetic TerminalSessionInfo for store & drawer rendering tests.
function makeSession(
  terminalId: string,
  label: string,
  root: ExecutionRootContext,
  overrides: Partial<TerminalSessionInfo> = {},
): TerminalSessionInfo {
  return {
    terminalId,
    workspaceId: root.workspaceId,
    worktreePath: root.worktreePath,
    executionRootKey: root.executionRootKey,
    cwd: root.executionPath,
    shell: "pwsh.exe",
    label,
    status: "running",
    pid: 1001,
    exitCode: null,
    exitSignal: null,
    cols: 120,
    rows: 30,
    error: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

// Creates a fake xterm buffer line with explicit wide-char cell widths for column mapping tests.
function makeWideBufferLine(
  text: string,
): Pick<IBufferLine, "length" | "getCell"> {
  const cells: Array<{ chars: string; width: number }> = [];
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isWide =
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef);
    cells.push({ chars: ch, width: isWide ? 2 : 1 });
    if (isWide) {
      cells.push({ chars: "", width: 0 });
    }
  }
  return {
    length: cells.length,
    getCell(col: number): IBufferCell | undefined {
      const entry = cells[col];
      if (!entry) return undefined;
      return {
        getChars: () => entry.chars,
        getWidth: () => entry.width,
      } as unknown as IBufferCell;
    },
  };
}

beforeEach(() => {
  resetAppStateForTests();
});

afterEach(async () => {
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

describe("terminal collaboration enhancements", () => {
  test("official @xterm/addon-unicode11 and @xterm/addon-search instantiate and read semantic App.css decorations", () => {
    const unicodeAddon = new Unicode11Addon();
    const searchAddon = new SearchAddon({ highlightLimit: 1000 });
    expect(typeof unicodeAddon.activate).toBe("function");
    expect(typeof searchAddon.findNext).toBe("function");
    expect(typeof searchAddon.findPrevious).toBe("function");

    // Reads #RRGGBB semantic decoration tokens from CSS variables with zero hardcoded fallbacks in TS.
    const tokens: Record<string, string> = {
      "--terminal-search-match-bg": "#fde68a",
      "--terminal-search-match-border": "#d97706",
      "--terminal-search-active-bg": "#f59e0b",
      "--terminal-search-active-border": "#b45309",
    };
    const decorations = readTerminalSearchDecorations({
      getPropertyValue: (name) => tokens[name] ?? "",
    });
    expect(decorations).toEqual({
      matchBackground: "#fde68a",
      matchBorder: "#d97706",
      matchOverviewRuler: "#d97706",
      activeMatchBackground: "#f59e0b",
      activeMatchBorder: "#b45309",
      activeMatchColorOverviewRuler: "#b45309",
    });
    expect(
      readTerminalSearchDecorations({ getPropertyValue: () => "" }),
    ).toBeUndefined();
  });

  test("evaluateTerminalKeyEvent routes Mod+F to search while honoring IME, modal blocking, and global shortcut priority", () => {
    const winFind = evaluateTerminalKeyEvent({
      event: makeKeyEvent({ key: "f", ctrlKey: true }),
      platform: "windows",
      hasSelection: false,
    });
    expect(winFind).toEqual({
      allowXterm: false,
      preventDefault: true,
      action: "find",
    });

    const macFind = evaluateTerminalKeyEvent({
      event: makeKeyEvent({ key: "f", metaKey: true }),
      platform: "macos",
      hasSelection: false,
    });
    expect(macFind.action).toBe("find");

    // IME composition yields cleanly so CJK candidates are never intercepted.
    const imeFind = evaluateTerminalKeyEvent({
      event: makeKeyEvent({ key: "f", ctrlKey: true, isComposing: true }),
      platform: "windows",
      hasSelection: false,
    });
    expect(imeFind).toEqual({
      allowXterm: true,
      preventDefault: false,
      action: "none",
    });

    // Blocking modal prevents terminal find from stealing Mod+F.
    const modalFind = evaluateTerminalKeyEvent({
      event: makeKeyEvent({ key: "f", ctrlKey: true }),
      platform: "windows",
      hasSelection: false,
      modalOpen: true,
    });
    expect(modalFind.action).toBe("none");

    // Win/Linux keep Ctrl+J for TTY apps instead of bubbling toggle-terminal; macOS Cmd+J bubbles out.
    const winToggleTerminal = evaluateTerminalKeyEvent({
      event: makeKeyEvent({ key: "j", ctrlKey: true }),
      platform: "windows",
      hasSelection: false,
    });
    expect(winToggleTerminal.action).toBe("none");
    const macToggleTerminal = evaluateTerminalKeyEvent({
      event: makeKeyEvent({ key: "j", metaKey: true }),
      platform: "macos",
      hasSelection: false,
    });
    expect(macToggleTerminal.action).toBe("bubble-app-shortcut");
  });

  test("TerminalSearchBar validates regex and renders match counts, options, and clear control in zh-CN and en-US", async () => {
    expect(isValidTerminalSearchRegex("foo.*bar", true)).toBe(true);
    expect(isValidTerminalSearchRegex("[unclosed", true)).toBe(false);
    expect(isValidTerminalSearchRegex("[unclosed", false)).toBe(true);

    await i18n.changeLanguage("zh-CN");
    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(TerminalSearchBar, {
          query: "error",
          caseSensitive: true,
          regex: false,
          resultIndex: 1,
          resultCount: 5,
          focusNonce: 1,
          onQueryChange: NOOP,
          onToggleCaseSensitive: NOOP,
          onToggleRegex: NOOP,
          onClear: NOOP,
          onNext: NOOP,
          onPrev: NOOP,
          onClose: NOOP,
        }),
      ),
    );
    expect(zhHtml).toContain('data-testid="terminal-search-bar"');
    expect(zhHtml).toContain('data-testid="terminal-search-clear"');
    expect(zhHtml).toContain('data-testid="terminal-search-case"');
    expect(zhHtml).toContain('aria-pressed="true"');
    expect(zhHtml).toContain("2 / 5");
    expect(zhHtml).not.toContain("线程");

    await i18n.changeLanguage("en-US");
    const invalidRegexHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(TerminalSearchBar, {
          query: "[bad",
          caseSensitive: false,
          regex: true,
          resultIndex: -1,
          resultCount: 0,
          focusNonce: 1,
          onQueryChange: NOOP,
          onToggleCaseSensitive: NOOP,
          onToggleRegex: NOOP,
          onClear: NOOP,
          onNext: NOOP,
          onPrev: NOOP,
          onClose: NOOP,
        }),
      ),
    );
    expect(invalidRegexHtml).toContain("Invalid regex");
    expect(invalidRegexHtml).toContain("text-destructive");
  });

  test("parseTerminalPathCandidates extracts relative/absolute :line:col, (line,col), #L, and Python tracebacks while rejecting escapes and URLs", () => {
    const winRoot = "D:\\Project\\Pamu";
    const line1 =
      "error --> src/main.rs:42:13 and apps/desktop/ui/App.tsx(108,5) and D:\\Project\\Pamu\\core\\runtime\\src\\lib.rs:55:4: and D:\\Project\\Pamu\\src\\main.ts(10, 5)";
    const parsed1 = parseTerminalPathCandidates(line1, winRoot);
    expect(
      parsed1.map((p) => ({
        rel: p.relativePath,
        line: p.line,
        col: p.column,
      })),
    ).toEqual([
      { rel: "src/main.rs", line: 42, col: 13 },
      { rel: "apps/desktop/ui/App.tsx", line: 108, col: 5 },
      { rel: "core/runtime/src/lib.rs", line: 55, col: 4 },
      { rel: "src/main.ts", line: 10, col: 5 },
    ]);

    // Wrapped long paths spanning two xterm buffer rows reconstruct cleanly and map to a multi-row range.
    const row1 = makeWideBufferLine("error: D:\\Project\\Pamu\\core\\");
    const row2 = makeWideBufferLine("runtime\\src\\lib.rs:88:2");
    const fakeBuffer = {
      length: 2,
      getLine: (idx: number) =>
        idx === 0
          ? {
              ...row1,
              isWrapped: false,
              translateToString: () => "error: D:\\Project\\Pamu\\core\\",
            }
          : idx === 1
            ? {
                ...row2,
                isWrapped: true,
                translateToString: () => "runtime\\src\\lib.rs:88:2",
              }
            : undefined,
    };
    const wrapped = collectLogicalWrappedLine(fakeBuffer as never, 2);
    if (!wrapped) throw new Error("expected logical wrapped line");
    const wrappedCandidates = parseTerminalPathCandidates(
      wrapped.text,
      winRoot,
    );
    expect(wrappedCandidates).toHaveLength(1);
    expect(wrappedCandidates[0]?.relativePath).toBe("core/runtime/src/lib.rs");
    expect(wrappedCandidates[0]?.line).toBe(88);
    expect(wrappedCandidates[0]?.column).toBe(2);
    const wrappedRange = mapWrappedSpanToBufferRange(
      wrapped,
      wrappedCandidates[0]?.startIndex ?? 0,
      wrappedCandidates[0]?.endIndex ?? 0,
    );
    expect(wrappedRange).toEqual({
      start: { x: 8, y: 1 },
      end: { x: 23, y: 2 },
    });

    const pyLine =
      '  File "scripts/check-repo-invariants.mjs", line 77, in run';
    const parsedPy = parseTerminalPathCandidates(pyLine, winRoot);
    expect(parsedPy).toHaveLength(1);
    expect(parsedPy[0]?.relativePath).toBe("scripts/check-repo-invariants.mjs");
    expect(parsedPy[0]?.line).toBe(77);

    // Rejects outside absolute paths, parent traversal escapes, and HTTP/HTTPS URLs.
    const unsafeLine =
      "See https://github.com/Buktal/pamu/blob/main/src/lib.rs:10 or ../../etc/passwd:1 or C:\\Windows\\System32\\cmd.exe:1";
    expect(parseTerminalPathCandidates(unsafeLine, winRoot)).toEqual([]);

    // Wide CJK characters before a path map to accurate 1-based xterm cell columns.
    const cjkLineText = "错误：src/main.rs:42:5";
    const cjkParsed = parseTerminalPathCandidates(cjkLineText, winRoot);
    expect(cjkParsed).toHaveLength(1);
    const fakeLine = makeWideBufferLine(cjkLineText);
    const cols = mapStringSpanToBufferCols(
      fakeLine,
      cjkParsed[0]?.startIndex ?? 0,
      cjkParsed[0]?.endIndex ?? 0,
    );
    // 3 double-width CJK chars (`错`, `误`, `：`) occupy cells 1..6 -> path starts at cell 7.
    expect(cols.startCol).toBe(7);
    expect(cols.endCol).toBe(7 + "src/main.rs:42:5".length - 1);
  });

  test("createTerminalPathValidator caches physical Rust checks with bounded LRU cap and routes clicks to preview or external IDE", async () => {
    const root = makeRoot();
    let ipcCalls = 0;
    const openedExternalCalls: Array<{ relativePath: string; line?: number }> =
      [];
    installTestTransports({
      agent: {
        validateWorkspaceReferences: async ({ references }) => {
          ipcCalls += 1;
          return references.map(
            ({ relativePath }): WorkspaceReferenceValidation => ({
              relativePath,
              valid:
                relativePath.startsWith("src/") || relativePath === "dir/sub",
              kind:
                relativePath === "dir/sub"
                  ? "directory"
                  : relativePath.startsWith("src/")
                    ? "file"
                    : null,
              issue:
                relativePath.startsWith("src/") || relativePath === "dir/sub"
                  ? null
                  : "missing",
            }),
          );
        },
      },
      shell: {
        openInExternalEditor: async (params) => {
          if ("relativePath" in params && params.relativePath) {
            openedExternalCalls.push({
              relativePath: params.relativePath,
              line: params.line ?? undefined,
            });
          }
          throw new Error("editor not configured");
        },
      },
    });
    const validator = createTerminalPathValidator({
      maxEntries: 4,
      ttlMs: 15_000,
    });

    const first = await validator.verifyBatch(root, [
      "src/a.rs",
      "dir/sub",
      "missing/b.rs",
    ]);
    expect(first.has("src/a.rs")).toBe(true);
    // Directories must be rejected even when `valid: true` because preview opens files only.
    expect(first.has("dir/sub")).toBe(false);
    expect(first.has("missing/b.rs")).toBe(false);
    expect(ipcCalls).toBe(1);

    // Second lookup hits LRU cache with zero extra IPC.
    const second = await validator.verifyBatch(root, [
      "src/a.rs",
      "missing/b.rs",
    ]);
    expect(second.has("src/a.rs")).toBe(true);
    expect(ipcCalls).toBe(1);

    // Exceeding maxEntries bounds cache size strictly.
    await validator.verifyBatch(root, [
      "src/1.rs",
      "src/2.rs",
      "src/3.rs",
      "src/4.rs",
      "src/5.rs",
    ]);
    expect(validator.size()).toBeLessThanOrEqual(4);
    expect(MAX_TERMINAL_LINK_CACHE_ENTRIES).toBe(256);

    // Default click opens Files side pane and queues `pendingFileOpen` on `useWorkbenchSyncStore`.
    activateTerminalWorkspacePathLink({
      executionRoot: root,
      link: { relativePath: "src/a.rs", line: 42 },
      preferExternalEditor: false,
    });
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().activeSidePaneTabId).toBe("files");
    expect(useWorkbenchSyncStore.getState().pendingFileOpen).toMatchObject({
      workspaceId: root.workspaceId,
      rootKey: root.rootKey,
      relativePath: "src/a.rs",
      line: 42,
    });

    // Alt+Click routes to preferred external editor and propagates errors to toast handler.
    let capturedErr: unknown = null;
    activateTerminalWorkspacePathLink(
      {
        executionRoot: root,
        link: { relativePath: "src/a.rs", line: 99 },
        preferExternalEditor: true,
      },
      (err) => {
        capturedErr = err;
      },
    );
    await Promise.resolve();
    expect(openedExternalCalls).toEqual([
      { relativePath: "src/a.rs", line: 99 },
    ]);
    expect(capturedErr).toBeInstanceOf(Error);

    // HTTP/HTTPS web links propagate opener failures while unsafe schemes are rejected.
    expect(
      await openTerminalWebLink("javascript:alert(1)", async () => {}),
    ).toBe(false);
    await expect(
      openTerminalWebLink("https://example.com", async () => {
        throw new Error("browser launch failed");
      }),
    ).rejects.toThrow("browser launch failed");
  });

  test("selection quoting normalizes text, guards dynamic backtick fences, caps length, and publishes workbench sync event", () => {
    const formatted = formatTerminalSelectionQuote(
      "\r\n  error[E0308]: mismatched types   \r\n```rust\nlet x = 1;\n```\r\n\r\n",
      "pamu 2",
    );
    expect(formatted).not.toBeNull();
    expect(formatted?.truncated).toBe(false);
    expect(formatted?.text.startsWith("````terminal (pamu 2)\n")).toBe(true);
    expect(formatted?.text.endsWith("\n````")).toBe(true);

    // Enforces explicit upper bound without truncating silently.
    const huge = "x".repeat(MAX_TERMINAL_QUOTE_CHARS + 50);
    const bounded = formatTerminalSelectionQuote(huge, "pamu");
    expect(bounded?.truncated).toBe(true);
    expect(bounded?.text).toContain("... [truncated]");

    // Rejects cleanly when no active editable composer is mounted.
    expect(
      quoteTerminalSelectionToComposer("cargo test failed", "pamu"),
    ).toEqual({ status: "no_composer" });
    expect(useDraftStore.getState().pendingComposerInserts).toHaveLength(0);

    // Publishes normalized quote onto the unified `useDraftStore` insert queue when an editable composer is mounted.
    const detach = useDraftStore.getState().attachComposerReferenceTarget();
    try {
      const res = quoteTerminalSelectionToComposer("cargo test failed", "pamu");
      expect(res).toEqual({ status: "inserted", truncated: false });
      const pending = useDraftStore.getState().pendingComposerInserts[0];
      expect(pending?.kind).toBe("text");
      if (pending?.kind === "text") {
        expect(pending.source).toBe("terminal");
        expect(pending.text).toContain("```terminal (pamu)");
        expect(pending.text).toContain("cargo test failed");
      }
    } finally {
      detach();
    }
  });

  test("split panes enforce execution-root/global caps, support horizontal & vertical orientations, focus/close collapse, and unified wording", async () => {
    const root = makeRoot();
    let seq = 0;
    const sessions = new Map<string, TerminalSessionInfo>();
    installTestTransports({
      agent: {
        createTerminal: async (input) => {
          const activeGlobal = [...sessions.values()].filter(
            (s) => s.status === "running" || s.status === "starting",
          ).length;
          if (activeGlobal >= MAX_ACTIVE_TERMINALS_GLOBAL) {
            throw new CommandFailure({
              code: "terminal_global_limit_reached",
              message: "Global active terminal cap reached",
            });
          }
          seq += 1;
          const created = makeSession(
            `t-${seq}`,
            input.label ?? `pamu ${seq}`,
            root,
          );
          sessions.set(created.terminalId, created);
          return created;
        },
        listTerminals: async () => [...sessions.values()],
        stopTerminal: async (id) => {
          const cur = sessions.get(id);
          if (!cur) throw new Error(`missing session ${id}`);
          const next: TerminalSessionInfo = {
            ...cur,
            status: "exited",
            exitCode: 0,
          };
          sessions.set(id, next);
          return next;
        },
        restartTerminal: async (id) => {
          const cur = sessions.get(id);
          if (!cur) throw new Error(`missing session ${id}`);
          return cur;
        },
        clearTerminal: async () => {},
        closeTerminal: async (id) => {
          sessions.delete(id);
        },
      },
    });

    const store = createTerminalStore();
    const t1 = await store.getState().createTab(root);
    expect(t1?.terminalId).toBe("t-1");

    // Horizontal split spawns t-2 beside t-1 and focuses t-2.
    const t2 = await store.getState().splitPane(root, "horizontal");
    expect(t2?.terminalId).toBe("t-2");
    let slice = getExecutionRootTerminalState(
      store.getState().byRoot,
      root.rootKey,
    );
    expect(slice.splitLayout).toEqual({
      orientation: "horizontal",
      paneTerminalIds: ["t-1", "t-2"],
    });
    expect(slice.activeTerminalId).toBe("t-2");
    expect(getVisibleTerminalPanes(slice).map((p) => p.terminalId)).toEqual([
      "t-1",
      "t-2",
    ]);

    // Switching orientation to vertical while adding a 3rd and 4th pane keeps all 4 visible.
    await store.getState().splitPane(root, "vertical");
    await store.getState().splitPane(root, "vertical");
    // 5th split succeeds (no per-root cap of 4); global active cap is 64.
    const fifth = await store.getState().splitPane(root, "horizontal");
    expect(fifth?.terminalId).toBe("t-5");
    slice = getExecutionRootTerminalState(
      store.getState().byRoot,
      root.rootKey,
    );
    expect(slice.tabs).toHaveLength(5);
    expect(MAX_ACTIVE_TERMINALS_GLOBAL).toBe(64);

    // Renders split drawer in zh-CN verifying split panes, headers, and toolbar controls.
    await i18n.changeLanguage("zh-CN");
    const renderStore = createTerminalStore({
      drawerOpen: true,
      byRoot: store.getState().byRoot,
    });
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          TooltipProvider,
          null,
          createElement(TerminalDrawer, {
            executionRoot: root,
            terminalStore: renderStore,
          }),
        ),
      ),
    );
    expect(html).toContain('data-testid="terminal-split-group-horizontal"');
    expect(html).toContain('data-testid="terminal-split-pane-header-t-1"');
    expect(html).toContain('data-testid="terminal-split-pane-header-t-5"');
    expect(html).toContain('data-testid="terminal-split-horizontal-button"');
    expect(html).toContain('data-testid="terminal-split-vertical-button"');
    expect(html).toContain('data-testid="terminal-unsplit-button"');
    expect(html).toContain('data-testid="terminal-search-button"');
    expect(html).toContain('data-testid="terminal-quote-selection-button"');
    expect(html).toContain('data-testid="terminal-split-pane-quote-t-1"');
    expect(html).toContain('data-testid="terminal-tab-split-indicator-t-1"');
    expect(html).toContain('data-testid="terminal-tab-split-indicator-t-5"');
    expect(html).not.toContain("执行根目录");
    expect(html).not.toContain("当前工作区最多打开");
    expect(html).not.toContain("线程");

    // Closing panes down to 1 collapses splitLayout cleanly back to single-pane mode.
    await store.getState().closeTab(root.rootKey, "t-5");
    await store.getState().closeTab(root.rootKey, "t-4");
    await store.getState().closeTab(root.rootKey, "t-3");
    slice = getExecutionRootTerminalState(
      store.getState().byRoot,
      root.rootKey,
    );
    expect(slice.splitLayout?.paneTerminalIds).toEqual(["t-1", "t-2"]);
    await store.getState().closeTab(root.rootKey, "t-2");
    slice = getExecutionRootTerminalState(
      store.getState().byRoot,
      root.rootKey,
    );
    expect(slice.splitLayout).toBeNull();
    expect(slice.activeTerminalId).toBe("t-1");
  });

  test("buffer-tail quoting handles empty buffers, trims blank tails, joins wrapped lines, and truncates at MAX_TERMINAL_QUOTE_CHARS", () => {
    const makeBuffer = (
      rows: Array<{ text: string; isWrapped?: boolean }>,
    ): TerminalBufferLike => ({
      length: rows.length,
      getLine: (y) => {
        const entry = rows[y];
        if (!entry) return undefined;
        return {
          isWrapped: Boolean(entry.isWrapped),
          translateToString: (trimRight?: boolean) =>
            trimRight ? entry.text.replace(/[ \t]+$/g, "") : entry.text,
        };
      },
    });

    // Empty and whitespace-only buffers return empty without mutating the draft queue.
    const emptyBuf = makeBuffer([{ text: "   " }, { text: "\t  " }]);
    expect(readTerminalBufferTail(emptyBuf)).toEqual({
      text: "",
      truncated: false,
    });
    expect(formatTerminalBufferTailQuote(emptyBuf, "pamu")).toBeNull();
    expect(quoteTerminalBufferTailToComposer(emptyBuf, "pamu")).toEqual({
      status: "empty",
    });
    expect(useDraftStore.getState().pendingComposerInserts).toHaveLength(0);

    // Joins soft-wrapped lines and skips trailing blank viewport rows.
    const wrappedBuf = makeBuffer([
      { text: "   " },
      { text: "$ bun test" },
      { text: "error: expected " },
      { text: "true to be false   ", isWrapped: true },
      { text: "   " },
      { text: "" },
    ]);
    expect(readTerminalBufferTail(wrappedBuf)).toEqual({
      text: "$ bun test\nerror: expected true to be false",
      truncated: false,
    });

    // Truncates to newest lines bounded by MAX_TERMINAL_QUOTE_CHARS.
    const lineA = `old-${"a".repeat(MAX_TERMINAL_QUOTE_CHARS - 20)}`;
    const lineB = "newest-error-line";
    const oversizedBuf = makeBuffer([{ text: lineA }, { text: lineB }]);
    const tail = readTerminalBufferTail(oversizedBuf, MAX_TERMINAL_QUOTE_CHARS);
    expect(tail.truncated).toBe(true);
    expect(tail.text).toBe(lineB);
    expect(tail.text.length).toBeLessThanOrEqual(MAX_TERMINAL_QUOTE_CHARS);

    const formatted = formatTerminalBufferTailQuote(
      oversizedBuf,
      "pamu 1",
      MAX_TERMINAL_QUOTE_CHARS,
    );
    expect(formatted?.truncated).toBe(true);
    expect(formatted?.text).toContain("```terminal (pamu 1)");
    expect(formatted?.text).toContain("... [truncated]");
    expect(formatted?.text).toContain(lineB);

    // Publishes recent output quote into an active composer without manual text selection.
    const detach = useDraftStore.getState().attachComposerReferenceTarget();
    try {
      const outcome = quoteTerminalBufferTailToComposer(wrappedBuf, "pamu 1");
      expect(outcome).toEqual({ status: "inserted", truncated: false });
      const pending = useDraftStore.getState().pendingComposerInserts[0];
      expect(pending?.kind).toBe("text");
      if (pending?.kind === "text") {
        expect(pending.source).toBe("terminal");
        expect(pending.text).toContain("```terminal (pamu 1)");
        expect(pending.text).toContain("error: expected true to be false");
      }
    } finally {
      detach();
    }
  });
});
