/**
 * Regression tests for the bounded module-level terminal DOM host registry,
 * zero-rebuild tab/drawer/split keepalive, offscreen ResizeObserver pausing,
 * Windows ConPTY `windowsPty` options, and `Ctrl+C` clearSelection + native `term.paste()`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { HostPlatform, TerminalSessionInfo } from "@pamu/contracts";
import { resetTestTransports } from "#test/support/transportHarness";
import { attachTerminalKeyboardPolicy } from "@/features/terminal/TerminalViewport";
import {
  createTerminalHostRegistry,
  MAX_TERMINAL_HOST_ENTRIES,
  resolveWindowsPtyOptions,
  type TerminalHostInstance,
} from "@/features/terminal/terminalHostRegistry";

afterEach(() => {
  resetTestTransports();
});

// Minimal fake DOM node supporting appendChild / removeChild / parentNode tracking without JSDOM overhead.
interface FakeElement {
  id: string;
  parentNode: FakeElement | null;
  children: FakeElement[];
  appendChild(child: FakeElement): FakeElement;
  removeChild(child: FakeElement): FakeElement;
}

function createFakeElement(id: string): FakeElement {
  const el: FakeElement = {
    id,
    parentNode: null,
    children: [],
    appendChild(child) {
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) {
        el.children.splice(idx, 1);
      }
      if (child.parentNode === el) {
        child.parentNode = null;
      }
      return child;
    },
  };
  return el;
}

interface FakeObserverRecord {
  observed: FakeElement[];
  observeCount: number;
  disconnectCount: number;
  trigger: () => void;
}

// Builds a fake registry harness counting xterm creations, attach calls, fits, and ResizeObserver transitions.
function createRegistryHarness(maxEntries = MAX_TERMINAL_HOST_ENTRIES) {
  const stash = createFakeElement("stash");
  const createdById = new Map<string, number>();
  const disposedIds: string[] = [];
  const fitRequests: Array<{ terminalId: string; dragging: boolean }> = [];
  const observers = new Map<string, FakeObserverRecord>();
  const instances = new Map<string, TerminalHostInstance>();

  const registry = createTerminalHostRegistry({
    maxEntries,
    getStashContainer: () => stash as unknown as HTMLDivElement,
    createHostElement: (terminalId) =>
      createFakeElement(`host-${terminalId}`) as unknown as HTMLDivElement,
    createResizeObserver: (onResize) => {
      let currentTarget: FakeElement | null = null;
      const record: FakeObserverRecord = {
        observed: [],
        observeCount: 0,
        disconnectCount: 0,
        trigger: () => {
          if (currentTarget) onResize();
        },
      };
      return {
        observe(target: Element) {
          const fake = target as unknown as FakeElement;
          currentTarget = fake;
          record.observed.push(fake);
          record.observeCount += 1;
          observers.set(fake.id, record);
        },
        unobserve() {},
        disconnect() {
          currentTarget = null;
          record.disconnectCount += 1;
        },
      } as unknown as ResizeObserver;
    },
    createInstance: (terminalId, hostEl, bindings) => {
      createdById.set(terminalId, (createdById.get(terminalId) ?? 0) + 1);
      const selection = false;
      let focusCount = 0;
      const instance: TerminalHostInstance = {
        hostEl,
        term: {
          hasSelection: () => selection,
          focus: () => {
            focusCount += 1;
          },
          options: {},
        } as unknown as TerminalHostInstance["term"],
        searchAddon: {
          clearDecorations: () => {},
        } as unknown as TerminalHostInstance["searchAddon"],
        controller: {
          attach: async () => {},
          requestFit: (opts?: { dragging?: boolean; immediate?: boolean }) => {
            fitRequests.push({
              terminalId,
              dragging: Boolean(opts?.dragging),
            });
          },
          flushFit: () => {
            fitRequests.push({ terminalId, dragging: false });
          },
          dispose: () => {},
        } as unknown as TerminalHostInstance["controller"],
        dispose: () => {
          disposedIds.push(terminalId);
          void bindings;
          void selection;
          void focusCount;
        },
      };
      instances.set(terminalId, instance);
      return instance;
    },
  });

  const makeBindings = (overrides?: { dragging?: boolean }) => ({
    executionRootRef: { current: null },
    platformRef: { current: "windows" as HostPlatform },
    windowsBuildNumberRef: { current: 26100 as number | null },
    isResizingRef: { current: Boolean(overrides?.dragging) },
    allowEscapeFocusInModalRef: { current: false },
    callbacksRef: {
      current: {
        onSessionChange: (_session: TerminalSessionInfo) => {},
        onConnectionStateChange: () => {},
        onClosed: () => {},
      },
    },
    searchCallbacksRef: {
      current: {
        openSearchBar: () => {},
        refreshThemeDecorations: () => {},
        handleResultsChange: () => {},
      },
    },
    onHoverPathLinkChange: () => {},
    onTerminalFocusChange: () => {},
  });

  return {
    registry,
    stash,
    createdById,
    disposedIds,
    fitRequests,
    observers,
    instances,
    makeBindings,
  };
}

describe("terminalHostRegistry keepalive, ResizeObserver pause, and bounded LRU", () => {
  test("reuses the exact xterm host across tab switches, drawer collapse/expand, and split/unsplit without rebuilding", () => {
    const h = createRegistryHarness();
    const slotSingle1 = createFakeElement("slot-single-1");
    const slotSingle2 = createFakeElement("slot-single-2");
    const slotSplitLeft = createFakeElement("slot-split-left");
    const slotSplitRight = createFakeElement("slot-split-right");
    const slotVerticalTop = createFakeElement("slot-vertical-top");
    const slotFinalSingle = createFakeElement("slot-final-single");

    // 1. Mount tab-1 in single pane.
    const first = h.registry.acquire(
      "term-1",
      slotSingle1 as unknown as HTMLDivElement,
      h.makeBindings(),
    );
    expect(h.createdById.get("term-1")).toBe(1);
    expect(slotSingle1.children).toHaveLength(1);
    expect(h.observers.get("host-term-1")?.observeCount).toBe(1);

    // 2. Switch to tab-2: tab-1 stashes offscreen and pauses ResizeObserver (0x0 ticks ignored).
    h.registry.stash("term-1", slotSingle1 as unknown as HTMLDivElement);
    expect(h.stash.children.map((c) => c.id)).toContain("host-term-1");
    expect(h.observers.get("host-term-1")?.disconnectCount).toBe(1);
    const fitsBeforeStashTick = h.fitRequests.length;
    h.observers.get("host-term-1")?.trigger();
    expect(h.fitRequests.length).toBe(fitsBeforeStashTick);

    h.registry.acquire(
      "term-2",
      slotSingle2 as unknown as HTMLDivElement,
      h.makeBindings(),
    );
    expect(h.createdById.get("term-2")).toBe(1);

    // 3. Switch to horizontal split (tab-1 + tab-2): reuses BOTH hosts without recreating xterm.
    h.registry.stash("term-2", slotSingle2 as unknown as HTMLDivElement);
    const splitA = h.registry.acquire(
      "term-1",
      slotSplitLeft as unknown as HTMLDivElement,
      h.makeBindings(),
    );
    const splitB = h.registry.acquire(
      "term-2",
      slotSplitRight as unknown as HTMLDivElement,
      h.makeBindings(),
    );
    expect(splitA.term).toBe(first.term);
    expect(splitA.hostEl).toBe(first.hostEl);
    expect(h.createdById.get("term-1")).toBe(1);
    expect(h.createdById.get("term-2")).toBe(1);
    expect(h.observers.get("host-term-1")?.observeCount).toBe(2);
    expect(
      h.fitRequests.filter((f) => f.terminalId === "term-1").length,
    ).toBeGreaterThanOrEqual(1);

    // 4. Switch split direction (horizontal -> vertical) and collapse/expand drawer -> still zero rebuild!
    h.registry.stash("term-1", slotSplitLeft as unknown as HTMLDivElement);
    const verticalA = h.registry.acquire(
      "term-1",
      slotVerticalTop as unknown as HTMLDivElement,
      h.makeBindings(),
    );
    expect(verticalA.term).toBe(first.term);

    // Stash from stale slot is ignored if already reparented into a newer slot.
    h.registry.stash("term-1", slotSplitLeft as unknown as HTMLDivElement);
    expect(slotVerticalTop.children.map((c) => c.id)).toEqual(["host-term-1"]);

    // Collapse drawer -> stash pauses ResizeObserver -> re-open -> re-attach calls requestFit().
    h.registry.stash("term-1", slotVerticalTop as unknown as HTMLDivElement);
    const fitsBeforeReopen = h.fitRequests.length;
    const reopened = h.registry.acquire(
      "term-1",
      slotFinalSingle as unknown as HTMLDivElement,
      h.makeBindings(),
    );
    expect(reopened.term).toBe(first.term);
    expect(h.createdById.get("term-1")).toBe(1);
    expect(h.fitRequests.length).toBeGreaterThan(fitsBeforeReopen);
    expect(splitB.hostEl).toBeDefined();

    // Explicit disposal cleans up host and removes from registry.
    h.registry.dispose("term-1");
    expect(h.disposedIds).toContain("term-1");
    h.registry.disposeAll();
  });

  test("enforces exact MAX_TERMINAL_HOST_ENTRIES bound and LRU-evicts oldest stashed entry without touching attached hosts", () => {
    expect(MAX_TERMINAL_HOST_ENTRIES).toBe(64);
    const h = createRegistryHarness(3);
    const slotA = createFakeElement("slot-a");
    const slotB = createFakeElement("slot-b");
    const slotC = createFakeElement("slot-c");
    const slotD = createFakeElement("slot-d");

    // Mount A (stays attached/visible), mount+stash B (oldest stashed), mount+stash C (newer stashed).
    h.registry.acquire(
      "term-a",
      slotA as unknown as HTMLDivElement,
      h.makeBindings(),
    );
    h.registry.acquire(
      "term-b",
      slotB as unknown as HTMLDivElement,
      h.makeBindings(),
    );
    h.registry.stash("term-b", slotB as unknown as HTMLDivElement);
    h.registry.acquire(
      "term-c",
      slotC as unknown as HTMLDivElement,
      h.makeBindings(),
    );
    h.registry.stash("term-c", slotC as unknown as HTMLDivElement);
    expect(h.registry.size()).toBe(3);
    expect(h.disposedIds).toEqual([]);

    // 4th entry exceeds cap=3 -> must evict oldest STASHED entry ("term-b"), keeping visible "term-a" and newer "term-c".
    h.registry.acquire(
      "term-d",
      slotD as unknown as HTMLDivElement,
      h.makeBindings(),
    );
    expect(h.registry.size()).toBe(3);
    expect(h.disposedIds).toEqual(["term-b"]);
    expect(h.registry.has("term-a")).toBe(true);
    expect(h.registry.has("term-b")).toBe(false);
    expect(h.registry.has("term-c")).toBe(true);
    expect(h.registry.has("term-d")).toBe(true);
    h.registry.disposeAll();
  });

  test("resolves Windows ConPTY options with buildNumber on Windows and undefined on macOS/Linux", () => {
    expect(resolveWindowsPtyOptions("windows", 26100)).toEqual({
      backend: "conpty",
      buildNumber: 26100,
    });
    expect(resolveWindowsPtyOptions("windows", 19045)).toEqual({
      backend: "conpty",
      buildNumber: 19045,
    });
    expect(resolveWindowsPtyOptions("windows", null)).toEqual({
      backend: "conpty",
    });
    expect(resolveWindowsPtyOptions("macos", 26100)).toBeUndefined();
    expect(resolveWindowsPtyOptions("linux", 26100)).toBeUndefined();
  });

  test("Ctrl+C copy clears xterm selection and Ctrl+V paste routes through native term.paste()", async () => {
    const originalClipboard = navigator.clipboard;
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
        readText: async () => "pasted-line-1\npasted-line-2",
      },
    });

    try {
      let handler: ((e: KeyboardEvent) => boolean) | null = null;
      let selected = "hello world";
      let clearSelectionCalls = 0;
      const pasted: string[] = [];
      const rawWrites: string[] = [];

      attachTerminalKeyboardPolicy(
        {
          attachCustomKeyEventHandler(fn) {
            handler = fn;
          },
          hasSelection: () => selected.length > 0,
          getSelection: () => selected,
          clearSelection: () => {
            clearSelectionCalls += 1;
            selected = "";
          },
          paste: (text: string) => {
            pasted.push(text);
          },
          blur: () => {},
        },
        {
          writeInput: async (text: string) => {
            rawWrites.push(text);
          },
        },
        { current: "windows" },
        {
          onOpenFind: () => {},
          onEscapeFocus: () => {},
        },
      );

      if (!handler) throw new Error("Expected custom key handler");
      const runHandler = handler as (e: KeyboardEvent) => boolean;

      // 1. Ctrl+C with selection copies text AND clears selection so next Ctrl+C sends SIGINT.
      const copyEvent = {
        type: "keydown",
        key: "c",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        keyCode: 67,
        preventDefault() {},
        stopPropagation() {},
      } as unknown as KeyboardEvent;
      expect(runHandler(copyEvent)).toBe(false);
      expect(clearSelectionCalls).toBe(1);
      expect(selected).toBe("");
      await Promise.resolve();
      expect(copied).toEqual(["hello world"]);

      // Second Ctrl+C now passes through to xterm (SIGINT).
      expect(runHandler(copyEvent)).toBe(true);

      // 2. Ctrl+V routes clipboard text through native `term.paste(text)` rather than bypassing to raw writeInput.
      const pasteEvent = {
        type: "keydown",
        key: "v",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        keyCode: 86,
        preventDefault() {},
        stopPropagation() {},
      } as unknown as KeyboardEvent;
      expect(runHandler(pasteEvent)).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(pasted).toEqual(["pasted-line-1\npasted-line-2"]);
      expect(rawWrites).toEqual([]);
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
    }
  });
});
