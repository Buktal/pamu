/**
 * Regression tests for CJK IME Escape stop-propagation across CommandPaletteDialog,
 * HomeWorkspacePopover, and ModelPickerPopover, plus CommandPalette selectedIndex reset
 * on query changes and arriving async search results.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { Workspace } from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  Children,
  createElement,
  isValidElement,
  type ReactElement,
  type KeyboardEvent as ReactKeyEvent,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  handlePaletteKeyDown,
  type PaletteKeyboardEvent,
  useThreadSearchDialogState,
} from "@/features/shell/command-palette/useThreadSearchDialogState";
import { useHomeWorkspacePicker } from "@/features/shell/home/useHomeWorkspacePicker";
import { ModelPickerSearchBar } from "@/features/threads/composer-catalog/ModelPickerSections";
import i18n from "@/i18n";
import { createImeCompositionGuard } from "@/lib/ime";
import {
  THREADS_QUERY_KEY,
  useDialogStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";

type AnyElement = ReactElement<Record<string, unknown>>;

const SAMPLE_WORKSPACES: Workspace[] = [
  {
    id: "ws-1",
    name: "Alpha",
    path: "/repo/alpha",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 2_000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  },
  {
    id: "ws-2",
    name: "Beta",
    path: "/repo/beta",
    available: true,
    isGitRepo: false,
    gitBranch: null,
    lastOpenedAt: 1_000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  },
];

function createHookHost(): HTMLElement {
  const ownerDocument = {
    nodeType: 9,
    defaultView: null,
    addEventListener() {},
    removeEventListener() {},
  };
  return {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    textContent: "",
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLElement;
}

async function withReactHookGlobals(
  run: (root: ReturnType<typeof createRoot>) => Promise<void>,
): Promise<void> {
  const originalWindow = globalThis.window;
  const originalRaf = globalThis.requestAnimationFrame;
  const prevAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  Object.defineProperty(globalThis, "window", {
    value: {
      event: undefined,
      document: { activeElement: null },
      HTMLIFrameElement: class FakeIFrame {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    value: () => 1,
    configurable: true,
    writable: true,
  });
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(createHookHost());
  try {
    await run(root);
  } finally {
    await act(async () => {
      root.unmount();
    });
    if (originalWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
    if (originalRaf === undefined) {
      Reflect.deleteProperty(globalThis, "requestAnimationFrame");
    } else {
      Object.defineProperty(globalThis, "requestAnimationFrame", {
        value: originalRaf,
        configurable: true,
        writable: true,
      });
    }
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = prevAct;
  }
}

function findElement(
  node: ReactNode,
  predicate: (el: AnyElement) => boolean,
): AnyElement | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as AnyElement;
  if (predicate(el)) return el;
  if (el.props.children !== undefined) {
    for (const child of Children.toArray(el.props.children as ReactNode)) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
  }
  return null;
}

function RenderProbe({ run }: { run: () => void }) {
  run();
  return null;
}

function PaletteStateProbe({
  onState,
}: {
  onState: (state: ReturnType<typeof useThreadSearchDialogState>) => void;
}) {
  onState(useThreadSearchDialogState("palette-reset-test"));
  return null;
}

function HomeWorkspacePickerProbe({
  workspaces,
  onPicker,
}: {
  workspaces: readonly Workspace[];
  onPicker: (picker: ReturnType<typeof useHomeWorkspacePicker>) => void;
}) {
  onPicker(
    useHomeWorkspacePicker({
      workspaces,
      onSelectWorkspace: () => {},
    }),
  );
  return null;
}

function makeKeyEvent(
  key: string,
  overrides: { isComposing?: boolean; keyCode?: number } = {},
): PaletteKeyboardEvent & { prevented: boolean; stopped: boolean } {
  const evt: PaletteKeyboardEvent & { prevented: boolean; stopped: boolean } = {
    key,
    prevented: false,
    stopped: false,
    preventDefault() {
      evt.prevented = true;
    },
    stopPropagation() {
      evt.stopped = true;
    },
    nativeEvent: {
      isComposing: overrides.isComposing ?? false,
      keyCode: overrides.keyCode ?? 0,
      key,
    },
  };
  return evt;
}

describe("IME Escape stop-propagation and Command Palette selectedIndex reset", () => {
  afterEach(() => {
    resetTestTransports();
    resetAppStateForTests();
  });

  test("handlePaletteKeyDown stops propagation on Escape/Process during active or recent IME composition without closing dialog", () => {
    let closedCount = 0;
    const guard = createImeCompositionGuard(() => 1_000);
    guard.onCompositionStart();

    const escComposing = makeKeyEvent("Escape", { isComposing: true });
    handlePaletteKeyDown(escComposing, {
      unifiedRows: [],
      activeSelectedIndex: -1,
      setSelectedIndex: () => {},
      setSearchDialogOpen: (open) => {
        if (!open) closedCount += 1;
      },
      onSelectFile: () => {},
      onSelectHit: () => {},
      imeGuard: guard,
    });
    expect(escComposing.stopped).toBe(true);
    expect(closedCount).toBe(0);

    guard.onCompositionEnd();
    const escGrace = makeKeyEvent("Escape", { isComposing: false });
    handlePaletteKeyDown(escGrace, {
      unifiedRows: [],
      activeSelectedIndex: -1,
      setSelectedIndex: () => {},
      setSearchDialogOpen: (open) => {
        if (!open) closedCount += 1;
      },
      onSelectFile: () => {},
      onSelectHit: () => {},
      imeGuard: guard,
    });
    expect(escGrace.stopped).toBe(true);
    expect(closedCount).toBe(0);

    const processEvt = makeKeyEvent("Process", { keyCode: 229 });
    handlePaletteKeyDown(processEvt, {
      unifiedRows: [],
      activeSelectedIndex: -1,
      setSelectedIndex: () => {},
      setSearchDialogOpen: (open) => {
        if (!open) closedCount += 1;
      },
      onSelectFile: () => {},
      onSelectHit: () => {},
    });
    expect(processEvt.stopped).toBe(true);
    expect(closedCount).toBe(0);

    const plainEsc = makeKeyEvent("Escape");
    handlePaletteKeyDown(plainEsc, {
      unifiedRows: [],
      activeSelectedIndex: -1,
      setSelectedIndex: () => {},
      setSearchDialogOpen: (open) => {
        if (!open) closedCount += 1;
      },
      onSelectFile: () => {},
      onSelectHit: () => {},
    });
    expect(plainEsc.prevented).toBe(true);
    expect(plainEsc.stopped).toBe(true);
    expect(closedCount).toBe(1);
  });

  test("useThreadSearchDialogState resets selectedIndex to 0 on query changes and when async search results arrive", async () => {
    let resolveSearch!: (value: {
      query: string;
      mode: "fts_trigram";
      degradedShortQuery: boolean;
      truncated: boolean;
      hits: Array<{
        threadId: string;
        workspaceId: string | null;
        workspaceName: string | null;
        workspacePath: string;
        threadTitle: string;
        turnId: string | null;
        kind: "title";
        snippet: string;
        matchedAt: number;
        threadUpdatedAt: number;
      }>;
    }) => void;

    installTestTransports({
      agent: {
        searchThreads: () =>
          new Promise((resolve) => {
            resolveSearch = resolve;
          }),
        searchWorkspaceFiles: async () => ({
          query: "alpha",
          entries: [],
          truncated: false,
          rescanned: false,
        }),
      },
    });

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, refetchOnMount: false, retryOnMount: false },
      },
    });
    queryClient.setQueryData(WORKSPACES_QUERY_KEY, SAMPLE_WORKSPACES);
    queryClient.setQueryData(THREADS_QUERY_KEY, []);
    useDialogStore.getState().setCommandPaletteOpen(true);

    let latestState!: ReturnType<typeof useThreadSearchDialogState>;

    await withReactHookGlobals(async (root) => {
      act(() => {
        root.render(
          createElement(
            I18nextProvider,
            { i18n },
            createElement(
              QueryClientProvider,
              { client: queryClient },
              createElement(PaletteStateProbe, {
                onState: (state) => {
                  latestState = state;
                },
              }),
            ),
          ),
        );
      });

      // Move selection away from 0, then change query -> selectedIndex resets to 0 immediately.
      act(() => {
        latestState.setSelectedIndex(2);
      });
      expect(latestState.activeSelectedIndex).toBe(2);

      act(() => {
        latestState.setQuery(">");
      });
      expect(latestState.activeSelectedIndex).toBe(0);

      // Move selection away from 0 while async query is in flight -> arriving results reset to 0.
      act(() => {
        latestState.setQuery("a");
      });
      await new Promise((resolve) => setTimeout(resolve, 180));
      expect(latestState.unifiedRows.length).toBeGreaterThanOrEqual(2);
      act(() => {
        latestState.setSelectedIndex(1);
      });
      expect(latestState.activeSelectedIndex).toBe(1);

      await act(async () => {
        resolveSearch({
          query: "a",
          mode: "fts_trigram",
          degradedShortQuery: false,
          truncated: false,
          hits: [
            {
              threadId: "t-1",
              workspaceId: "ws-1",
              workspaceName: "Alpha",
              workspacePath: "/repo/alpha",
              threadTitle: "Alpha result 1",
              turnId: null,
              kind: "title",
              snippet: "Alpha result 1",
              matchedAt: 100,
              threadUpdatedAt: 100,
            },
            {
              threadId: "t-2",
              workspaceId: "ws-1",
              workspaceName: "Alpha",
              workspacePath: "/repo/alpha",
              threadTitle: "Alpha result 2",
              turnId: null,
              kind: "title",
              snippet: "Alpha result 2",
              matchedAt: 90,
              threadUpdatedAt: 90,
            },
          ],
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latestState.activeSelectedIndex).toBe(0);
    });
  });

  test("useHomeWorkspacePicker guards CJK IME Escape propagation and keeps synchronous in-memory filtering", async () => {
    let latestPicker!: ReturnType<typeof useHomeWorkspacePicker>;

    await withReactHookGlobals(async (root) => {
      act(() => {
        root.render(
          createElement(HomeWorkspacePickerProbe, {
            workspaces: SAMPLE_WORKSPACES,
            onPicker: (picker) => {
              latestPicker = picker;
            },
          }),
        );
      });

      // Synchronous in-memory filter without debounce.
      act(() => {
        latestPicker.handleSearchChange("beta");
      });
      expect(latestPicker.filteredWorkspaces.map((w) => w.id)).toEqual([
        "ws-2",
      ]);

      // Active IME composition Escape stops propagation without clearing query.
      act(() => {
        latestPicker.handleCompositionStart();
      });
      const composingEsc = makeKeyEvent("Escape", { isComposing: true });
      act(() => {
        latestPicker.handleKeyDown(
          composingEsc as unknown as ReactKeyEvent<HTMLElement>,
        );
      });
      expect(composingEsc.stopped).toBe(true);
      expect(latestPicker.query).toBe("beta");

      // Post-composition grace window Escape also stops propagation without clearing query.
      act(() => {
        latestPicker.handleCompositionEnd();
      });
      const graceEsc = makeKeyEvent("Escape", { isComposing: false });
      act(() => {
        latestPicker.handleKeyDown(
          graceEsc as unknown as ReactKeyEvent<HTMLElement>,
        );
      });
      expect(graceEsc.stopped).toBe(true);
      expect(latestPicker.query).toBe("beta");

      // Reset via reopen -> plain Escape clears non-empty query and stops propagation.
      act(() => {
        latestPicker.handleOpenChange(false);
        latestPicker.handleOpenChange(true);
        latestPicker.handleSearchChange("alpha");
      });
      const clearEsc = makeKeyEvent("Escape");
      act(() => {
        latestPicker.handleKeyDown(
          clearEsc as unknown as ReactKeyEvent<HTMLElement>,
        );
      });
      expect(clearEsc.prevented).toBe(true);
      expect(clearEsc.stopped).toBe(true);
      expect(latestPicker.query).toBe("");

      // Plain Escape on empty query propagates so outer Popover closes.
      const closeEsc = makeKeyEvent("Escape");
      act(() => {
        latestPicker.handleKeyDown(
          closeEsc as unknown as ReactKeyEvent<HTMLElement>,
        );
      });
      expect(closeEsc.stopped).toBe(false);
    });
  });

  test("ModelPickerSearchBar wires IME composition handlers and stops Escape propagation during composition", () => {
    const changes: string[] = [];
    const inputRef = { current: null as HTMLInputElement | null };
    const listRef = { current: null as HTMLDivElement | null };

    const captureInput = (searchQuery: string) => {
      let tree: ReactNode = null;
      renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(RenderProbe, {
            run: () => {
              tree = ModelPickerSearchBar({
                searchQuery,
                searchInputRef: inputRef,
                listRef,
                onSearchChange: (next) => {
                  changes.push(next);
                },
              });
            },
          }),
        ),
      );
      return findElement(
        tree,
        (el) => el.props["data-testid"] === "model-picker-search",
      );
    };

    const inputWithQuery = captureInput("sonnet");
    expect(inputWithQuery).not.toBeNull();
    const onCompositionStart = inputWithQuery?.props.onCompositionStart as
      | (() => void)
      | undefined;
    const onCompositionEnd = inputWithQuery?.props.onCompositionEnd as
      | (() => void)
      | undefined;
    const onKeyDown = inputWithQuery?.props.onKeyDown as
      | ((event: PaletteKeyboardEvent) => void)
      | undefined;
    expect(typeof onCompositionStart).toBe("function");
    expect(typeof onCompositionEnd).toBe("function");
    expect(typeof onKeyDown).toBe("function");

    // Active IME composition Escape stops propagation without clearing searchQuery.
    onCompositionStart?.();
    const composingEsc = makeKeyEvent("Escape", { isComposing: true });
    onKeyDown?.(composingEsc);
    expect(composingEsc.stopped).toBe(true);
    expect(changes).toEqual([]);

    // Process key during composition stops propagation without clearing searchQuery.
    const processEvt = makeKeyEvent("Process", { keyCode: 229 });
    onKeyDown?.(processEvt);
    expect(processEvt.stopped).toBe(true);
    expect(changes).toEqual([]);

    // Non-composing Escape on non-empty query clears search and stops propagation.
    const freshInputWithQuery = captureInput("sonnet");
    const freshKeyDown = freshInputWithQuery?.props.onKeyDown as
      | ((event: PaletteKeyboardEvent) => void)
      | undefined;
    const clearEsc = makeKeyEvent("Escape");
    freshKeyDown?.(clearEsc);
    expect(clearEsc.prevented).toBe(true);
    expect(clearEsc.stopped).toBe(true);
    expect(changes).toEqual([""]);

    // Non-composing Escape on empty query propagates so outer Popover closes.
    const emptyInput = captureInput("");
    const emptyKeyDown = emptyInput?.props.onKeyDown as
      | ((event: PaletteKeyboardEvent) => void)
      | undefined;
    const closeEsc = makeKeyEvent("Escape");
    emptyKeyDown?.(closeEsc);
    expect(closeEsc.stopped).toBe(false);
  });
});
