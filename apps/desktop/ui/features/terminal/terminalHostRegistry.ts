/**
 * Bounded module-level DOM host registry (`MAX_TERMINAL_HOST_ENTRIES = 64`) keyed by `terminalId`.
 * Keeps `@xterm/xterm` instances, addons, and `TerminalViewportController` streams alive across
 * tab switches, drawer collapses, and single/split-pane orientation transitions without rebuilding
 * or truncating scrollback. Pauses `ResizeObserver` while stashed offscreen to prevent `0x0` resizes.
 */

import {
  type HostPlatform,
  TERMINAL_SCROLLBACK_MAX_LINES,
  type TerminalSessionInfo,
} from "@pamu/contracts";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { type IWindowsPty, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { openExternalUrl } from "@/agent/shell";
import {
  prefersReducedMotion,
  subscribeReducedMotion,
} from "@/components/motion";
import { writeClipboardText as writeSystemClipboardText } from "@/lib/clipboard";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { subscribeTerminalTypography } from "@/lib/theme";
import { appToast, isBlockingModalOpen, useSettingsStore } from "@/state";
import {
  createTerminalPathValidator,
  createTerminalWorkspaceLinkProvider,
} from "./collaboration";
import {
  observeTerminalTheme,
  readTerminalTheme,
  readTerminalTypography,
} from "./terminalTheme";
import {
  evaluateTerminalKeyEvent,
  openTerminalWebLink,
  type TerminalConnectionState,
  type TerminalDimensions,
  TerminalViewportController,
} from "./terminalViewportController";

/** Upper bound on cached terminal DOM hosts retained in memory (LRU-evicts oldest stashed entry). */
export const MAX_TERMINAL_HOST_ENTRIES = 64;

const SEARCH_HIGHLIGHT_LIMIT = 1_000;

export interface TerminalHostBindings {
  executionRootRef: { current: ExecutionRootContext | null };
  platformRef: { current: HostPlatform };
  windowsBuildNumberRef: { current: number | null | undefined };
  isResizingRef: { current: boolean };
  allowEscapeFocusInModalRef: { current: boolean };
  callbacksRef: {
    current: {
      onSessionChange: (session: TerminalSessionInfo) => void;
      onConnectionStateChange: (
        state: TerminalConnectionState,
        detail?: { droppedBytes?: number; errorMessage?: string },
      ) => void;
      onClosed: (terminalId: string) => void;
      onWriteError?: (terminalId: string, error: unknown) => void;
      onSelectionStateChange?: (hasSelection: boolean) => void;
      onEscapeFocus?: () => void;
    };
  };
  searchCallbacksRef: {
    current: {
      openSearchBar: () => void;
      refreshThemeDecorations: () => void;
      handleResultsChange: (resultIndex: number, resultCount: number) => void;
    };
  };
  onHoverPathLinkChange: (hovering: boolean) => void;
  onTerminalFocusChange: (focused: boolean) => void;
}

export interface TerminalHostInstance {
  hostEl: HTMLDivElement;
  term: Terminal;
  searchAddon: SearchAddon;
  controller: TerminalViewportController;
  dispose: () => void;
}

export interface AcquiredTerminalHost extends TerminalHostInstance {
  reused: boolean;
}

interface HostInstanceHooks {
  isAttached: () => boolean;
  onConnectionChange: (
    state: TerminalConnectionState,
    detail?: { droppedBytes?: number; errorMessage?: string },
  ) => void;
  onClosed: (closedId: string) => void;
}

export interface TerminalHostRegistryOptions {
  maxEntries?: number;
  getStashContainer?: () => HTMLDivElement | null;
  createHostElement?: (terminalId: string) => HTMLDivElement;
  createResizeObserver?: (onResize: () => void) => ResizeObserver | null;
  createInstance?: (
    terminalId: string,
    hostEl: HTMLDivElement,
    getBindings: () => TerminalHostBindings,
    hooks: HostInstanceHooks,
  ) => TerminalHostInstance;
}

export interface TerminalHostRegistry {
  acquire: (
    terminalId: string,
    slotEl: HTMLElement,
    bindings: TerminalHostBindings,
    options?: { autoFocus?: boolean },
  ) => AcquiredTerminalHost;
  updateBindings: (terminalId: string, bindings: TerminalHostBindings) => void;
  stash: (terminalId: string, expectedSlotEl?: HTMLElement | null) => void;
  dispose: (terminalId: string) => void;
  disposeAll: () => void;
  has: (terminalId: string) => boolean;
  size: () => number;
}

interface RegistryEntry {
  terminalId: string;
  instance: TerminalHostInstance;
  bindings: TerminalHostBindings;
  resizeObserver: ResizeObserver | null;
  attached: boolean;
  slotEl: HTMLElement | null;
  lastConnectionState: TerminalConnectionState;
  lastConnectionDetail?: { droppedBytes?: number; errorMessage?: string };
}

// Writes non-empty plain text to the system clipboard while tolerating unavailable permissions cleanly.
export async function writeTerminalClipboardText(text: string): Promise<void> {
  if (!text) return;
  await writeSystemClipboardText(text);
}

// Reads plain text from the system clipboard without throwing when permissions are unavailable.
export async function readTerminalClipboardText(): Promise<string> {
  if (typeof navigator === "undefined" || !navigator.clipboard) {
    return "";
  }
  try {
    return await navigator.clipboard.readText();
  } catch {
    return "";
  }
}

// Builds `@xterm/xterm` `windowsPty` options for Windows ConPTY, returning undefined on Unix hosts.
export function resolveWindowsPtyOptions(
  platform: HostPlatform,
  windowsBuildNumber?: number | null,
): IWindowsPty | undefined {
  if (platform !== "windows") return undefined;
  if (
    typeof windowsBuildNumber === "number" &&
    Number.isInteger(windowsBuildNumber) &&
    windowsBuildNumber > 0
  ) {
    return { backend: "conpty", buildNumber: windowsBuildNumber };
  }
  return { backend: "conpty" };
}

// Fits an xterm instance to its live host element and returns the resulting grid dimensions.
function fitTerminalToHost(
  host: HTMLDivElement,
  term: Terminal,
  fitAddon: FitAddon,
): TerminalDimensions | null {
  if (host.clientWidth <= 0 || host.clientHeight <= 0) return null;
  try {
    fitAddon.fit();
  } catch {
    return null;
  }
  return { cols: term.cols, rows: term.rows };
}

// Installs IME-safe shortcut bubbling, Shift+Escape focus release, Mod+F search, copy-with-clear, and native paste.
export function attachTerminalKeyboardPolicy(
  term: Pick<
    Terminal,
    | "attachCustomKeyEventHandler"
    | "hasSelection"
    | "getSelection"
    | "clearSelection"
    | "paste"
    | "blur"
  >,
  platformRef: { current: HostPlatform },
  handlers: {
    onOpenFind: () => void;
    onEscapeFocus: () => void;
    allowEscapeFocusInModalRef?: { current: boolean };
  },
): void {
  term.attachCustomKeyEventHandler((event) => {
    const decision = evaluateTerminalKeyEvent({
      event,
      platform: platformRef.current,
      hasSelection: term.hasSelection(),
      modalOpen: isBlockingModalOpen(),
      allowEscapeFocusInModal: Boolean(
        handlers.allowEscapeFocusInModalRef?.current,
      ),
      shortcutOverrides: useSettingsStore.getState().settings.shortcutOverrides,
    });
    if (decision.preventDefault) {
      event.preventDefault();
    }
    if (decision.stopPropagation) {
      event.stopPropagation();
    }
    if (decision.action === "copy") {
      const selected = term.getSelection();
      term.clearSelection();
      void writeTerminalClipboardText(selected);
    } else if (decision.action === "paste") {
      void readTerminalClipboardText().then((text) => {
        if (text) term.paste(text);
      });
    } else if (decision.action === "find") {
      handlers.onOpenFind();
    } else if (decision.action === "escape-focus") {
      term.blur();
      handlers.onEscapeFocus();
    }
    return decision.allowXterm;
  });
}

// Instantiates `@xterm/xterm` with Unicode 11, FitAddon, SearchAddon, WebLinksAddon, and path link provider.
function openXtermWithAddons(
  host: HTMLDivElement,
  getBindings: () => TerminalHostBindings,
  isAttached: () => boolean,
): {
  term: Terminal;
  fitAddon: FitAddon;
  searchAddon: SearchAddon;
  disposeAddons: () => void;
} {
  const initialBindings = getBindings();
  const typography = readTerminalTypography();
  const windowsPty = resolveWindowsPtyOptions(
    initialBindings.platformRef.current,
    initialBindings.windowsBuildNumberRef.current,
  );
  const term = new Terminal({
    cursorBlink: !prefersReducedMotion(),
    cursorStyle: "bar",
    fontFamily: typography.fontFamily,
    fontSize: typography.fontSize,
    lineHeight: typography.lineHeight,
    scrollback: TERMINAL_SCROLLBACK_MAX_LINES,
    theme: readTerminalTheme(),
    ...(windowsPty ? { windowsPty } : {}),
    // Disable xterm Alt+Click cursor moves so Alt+Click cleanly opens workspace file links in external editor.
    altClickMovesCursor: false,
    // Proposed API is required by official `@xterm/addon-unicode11` (`term.unicode.activeVersion = "11"`).
    allowProposedApi: true,
  });
  const fitAddon = new FitAddon();
  const unicode11Addon = new Unicode11Addon();
  const searchAddon = new SearchAddon({
    highlightLimit: SEARCH_HIGHLIGHT_LIMIT,
  });
  const webLinksAddon = new WebLinksAddon((_event, uri) => {
    void openTerminalWebLink(uri, openExternalUrl).catch((error) => {
      appToast.errorFromUnknown(error, "errors.openExternalUrlFailed");
    });
  });

  term.loadAddon(fitAddon);
  term.loadAddon(unicode11Addon);
  term.unicode.activeVersion = "11";
  term.loadAddon(searchAddon);
  term.loadAddon(webLinksAddon);

  const searchResultsDisposable = searchAddon.onDidChangeResults((event) => {
    if (isAttached()) {
      getBindings().searchCallbacksRef.current.handleResultsChange(
        event.resultIndex,
        event.resultCount,
      );
    }
  });
  const validator = createTerminalPathValidator();
  const linkProviderDisposable = term.registerLinkProvider(
    createTerminalWorkspaceLinkProvider({
      term,
      getExecutionRoot: () => getBindings().executionRootRef.current,
      validator,
      onHoverLinkChange: (hovering) => {
        if (isAttached()) getBindings().onHoverPathLinkChange(hovering);
      },
      onExternalError: (error) => {
        appToast.errorFromUnknown(error, "errors.openExternalEditorFailed");
      },
    }),
  );
  term.open(host);

  return {
    term,
    fitAddon,
    searchAddon,
    disposeAddons: () => {
      linkProviderDisposable.dispose();
      searchResultsDisposable.dispose();
      validator.clear();
    },
  };
}

// Creates one live xterm host instance wired to controller, keyboard policy, theme/typography, and focus hooks.
function createLiveXtermHostInstance(
  terminalId: string,
  host: HTMLDivElement,
  getBindings: () => TerminalHostBindings,
  hooks: HostInstanceHooks,
): TerminalHostInstance {
  const { term, fitAddon, searchAddon, disposeAddons } = openXtermWithAddons(
    host,
    getBindings,
    hooks.isAttached,
  );
  const controller = new TerminalViewportController({
    term,
    fit: () => fitTerminalToHost(host, term, fitAddon),
    onSessionChange: (updated) =>
      getBindings().callbacksRef.current.onSessionChange(updated),
    onConnectionStateChange: (state, detail) =>
      hooks.onConnectionChange(state, detail),
    onClosed: (closedId) => hooks.onClosed(closedId),
    onWriteError: (error) =>
      getBindings().callbacksRef.current.onWriteError?.(terminalId, error),
  });

  attachTerminalKeyboardPolicy(
    term,
    {
      get current() {
        return getBindings().platformRef.current;
      },
    },
    {
      onOpenFind: () =>
        getBindings().searchCallbacksRef.current.openSearchBar(),
      onEscapeFocus: () => getBindings().callbacksRef.current.onEscapeFocus?.(),
      allowEscapeFocusInModalRef: {
        get current() {
          return getBindings().allowEscapeFocusInModalRef.current;
        },
      },
    },
  );

  const selectionDisposable = term.onSelectionChange(() => {
    if (hooks.isAttached()) {
      getBindings().callbacksRef.current.onSelectionStateChange?.(
        term.hasSelection(),
      );
    }
  });
  const disposeThemeObserver = observeTerminalTheme((nextTheme) => {
    term.options.theme = nextTheme;
    if (hooks.isAttached()) {
      getBindings().searchCallbacksRef.current.refreshThemeDecorations();
    }
  });
  const disposeTypography = subscribeTerminalTypography((nextTypography) => {
    const nextLineHeight = Number(
      (nextTypography.lineHeight / nextTypography.fontSize).toFixed(3),
    );
    if (
      term.options.fontFamily === nextTypography.fontFamily &&
      term.options.fontSize === nextTypography.fontSize &&
      term.options.lineHeight === nextLineHeight
    ) {
      return;
    }
    term.options.fontFamily = nextTypography.fontFamily;
    term.options.fontSize = nextTypography.fontSize;
    term.options.lineHeight = nextLineHeight;
    if (hooks.isAttached()) controller.flushFit();
  });
  const disposeReducedMotion = subscribeReducedMotion((reduced) => {
    term.options.cursorBlink = !reduced;
  });

  const handleHostFocusIn = () => {
    if (hooks.isAttached()) getBindings().onTerminalFocusChange(true);
  };
  const handleHostFocusOut = (event: FocusEvent) => {
    if (
      hooks.isAttached() &&
      !host.contains(event.relatedTarget as Node | null)
    ) {
      getBindings().onTerminalFocusChange(false);
    }
  };
  host.addEventListener("focusin", handleHostFocusIn);
  host.addEventListener("focusout", handleHostFocusOut);

  return {
    hostEl: host,
    term,
    searchAddon,
    controller,
    dispose: () => {
      host.removeEventListener("focusin", handleHostFocusIn);
      host.removeEventListener("focusout", handleHostFocusOut);
      disposeReducedMotion();
      disposeTypography();
      disposeThemeObserver();
      selectionDisposable.dispose();
      disposeAddons();
      controller.dispose();
      term.dispose();
    },
  };
}

let cachedStashContainer: HTMLDivElement | null = null;

// Lazily creates one hidden offscreen DOM container used to stash detached terminal hosts.
function getDefaultStashContainer(): HTMLDivElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  if (cachedStashContainer?.isConnected) return cachedStashContainer;
  const el = document.createElement("div");
  el.setAttribute("data-pamu-terminal-stash", "true");
  el.setAttribute("aria-hidden", "true");
  el.inert = true;
  el.style.cssText =
    "position:fixed;left:-99999px;top:-99999px;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;";
  document.body.appendChild(el);
  cachedStashContainer = el;
  return el;
}

// Creates a styled persistent host wrapper element managed by the registry.
function createDefaultHostElement(): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "h-full w-full min-h-0 min-w-0 overflow-hidden";
  return el;
}

// Creates a browser `ResizeObserver` when available in the current runtime.
function createDefaultResizeObserver(
  onResize: () => void,
): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null;
  return new ResizeObserver(() => {
    onResize();
  });
}

// Updates `term.options.windowsPty` if a Windows host's build number hydrates after initial creation.
function syncEntryWindowsPty(entry: RegistryEntry): void {
  const nextPty = resolveWindowsPtyOptions(
    entry.bindings.platformRef.current,
    entry.bindings.windowsBuildNumberRef.current,
  );
  if (!nextPty) return;
  const prevPty = entry.instance.term.options.windowsPty;
  if (
    prevPty?.backend !== nextPty.backend ||
    prevPty?.buildNumber !== nextPty.buildNumber
  ) {
    entry.instance.term.options.windowsPty = nextPty;
  }
}

const NOOP = () => {};

// Replaces live viewport refs with a detached snapshot keeping only store lifecycle callbacks.
function detachStashedBindings(
  bindings: TerminalHostBindings,
): TerminalHostBindings {
  const { onSessionChange, onClosed, onWriteError } =
    bindings.callbacksRef.current;
  return {
    executionRootRef: { current: bindings.executionRootRef.current },
    platformRef: { current: bindings.platformRef.current },
    windowsBuildNumberRef: {
      current: bindings.windowsBuildNumberRef.current,
    },
    isResizingRef: { current: false },
    allowEscapeFocusInModalRef: { current: false },
    callbacksRef: {
      current: {
        onSessionChange,
        onConnectionStateChange: NOOP,
        onClosed,
        onWriteError,
      },
    },
    searchCallbacksRef: {
      current: {
        openSearchBar: NOOP,
        refreshThemeDecorations: NOOP,
        handleResultsChange: NOOP,
      },
    },
    onHoverPathLinkChange: NOOP,
    onTerminalFocusChange: NOOP,
  };
}

// Re-attaches an existing registry entry into `slotEl`, resuming ResizeObserver and requesting a fit.
function reattachExistingEntry(
  entries: Map<string, RegistryEntry>,
  entry: RegistryEntry,
  slotEl: HTMLElement,
  bindings: TerminalHostBindings,
  autoFocus: boolean,
): AcquiredTerminalHost {
  entry.bindings = bindings;
  entries.delete(entry.terminalId);
  entries.set(entry.terminalId, entry);
  syncEntryWindowsPty(entry);
  if (!entry.attached || entry.slotEl !== slotEl) {
    entry.resizeObserver?.disconnect();
    slotEl.appendChild(entry.instance.hostEl);
    entry.attached = true;
    entry.slotEl = slotEl;
    entry.resizeObserver?.observe(entry.instance.hostEl);
    bindings.callbacksRef.current.onConnectionStateChange(
      entry.lastConnectionState,
      entry.lastConnectionDetail,
    );
    bindings.callbacksRef.current.onSelectionStateChange?.(
      entry.instance.term.hasSelection(),
    );
    entry.instance.controller.requestFit({
      dragging: bindings.isResizingRef.current,
    });
  }
  if (autoFocus) {
    entry.instance.term.focus();
  }
  return { ...entry.instance, reused: true };
}

// Disposes one entry and removes its host element from the DOM.
function disposeRegistryEntry(
  entries: Map<string, RegistryEntry>,
  entry: RegistryEntry,
): void {
  entries.delete(entry.terminalId);
  entry.attached = false;
  entry.slotEl = null;
  entry.resizeObserver?.disconnect();
  entry.instance.dispose();
  entry.instance.hostEl.parentNode?.removeChild(entry.instance.hostEl);
}

// Evicts the least-recently-used detached entry (or oldest fallback) until `entries.size < maxEntries`.
function evictStashedEntriesToCapacity(
  entries: Map<string, RegistryEntry>,
  maxEntries: number,
): void {
  while (entries.size >= maxEntries) {
    let victim: RegistryEntry | undefined;
    for (const candidate of entries.values()) {
      if (!candidate.attached) {
        victim = candidate;
        break;
      }
    }
    victim ??= entries.values().next().value;
    if (!victim) break;
    disposeRegistryEntry(entries, victim);
  }
}

// Creates a bounded module-level DOM host registry keyed by `terminalId` with LRU stashed eviction.
export function createTerminalHostRegistry(
  options?: TerminalHostRegistryOptions,
): TerminalHostRegistry {
  const maxEntries = Math.max(
    1,
    options?.maxEntries ?? MAX_TERMINAL_HOST_ENTRIES,
  );
  const getStashContainer =
    options?.getStashContainer ?? getDefaultStashContainer;
  const createHostElement =
    options?.createHostElement ?? (() => createDefaultHostElement());
  const createResizeObserver =
    options?.createResizeObserver ?? createDefaultResizeObserver;
  const createInstance = options?.createInstance ?? createLiveXtermHostInstance;
  const entries = new Map<string, RegistryEntry>();

  const dispose = (terminalId: string) => {
    const entry = entries.get(terminalId);
    if (entry) disposeRegistryEntry(entries, entry);
  };

  return {
    acquire(terminalId, slotEl, bindings, acquireOptions) {
      const existing = entries.get(terminalId);
      if (existing) {
        return reattachExistingEntry(
          entries,
          existing,
          slotEl,
          bindings,
          Boolean(acquireOptions?.autoFocus),
        );
      }

      evictStashedEntriesToCapacity(entries, maxEntries);
      const hostEl = createHostElement(terminalId);
      slotEl.appendChild(hostEl);
      let entryRef: RegistryEntry | null = null;
      const instance = createInstance(
        terminalId,
        hostEl,
        () => entryRef?.bindings ?? bindings,
        {
          isAttached: () => entryRef?.attached ?? true,
          onConnectionChange: (state, detail) => {
            if (!entryRef) return;
            entryRef.lastConnectionState = state;
            entryRef.lastConnectionDetail = detail;
            if (entryRef.attached) {
              entryRef.bindings.callbacksRef.current.onConnectionStateChange(
                state,
                detail,
              );
            }
          },
          onClosed: (closedId) => {
            const onClosed = (entryRef?.bindings ?? bindings).callbacksRef
              .current.onClosed;
            dispose(terminalId);
            onClosed(closedId);
          },
        },
      );

      const entry: RegistryEntry = {
        terminalId,
        instance,
        bindings,
        resizeObserver: null,
        attached: true,
        slotEl,
        lastConnectionState: "connecting",
      };
      entryRef = entry;
      entry.resizeObserver = createResizeObserver(() => {
        if (!entry.attached) return;
        entry.instance.controller.requestFit({
          dragging: entry.bindings.isResizingRef.current,
        });
      });
      entry.resizeObserver?.observe(hostEl);
      entries.set(terminalId, entry);

      void entry.instance.controller.attach(terminalId).then(() => {
        if (entries.get(terminalId) !== entry || !entry.attached) return;
        entry.instance.controller.flushFit();
        if (acquireOptions?.autoFocus) {
          entry.instance.term.focus();
        }
      });

      return { ...entry.instance, reused: false };
    },

    updateBindings(terminalId, bindings) {
      const entry = entries.get(terminalId);
      if (!entry) return;
      entry.bindings = bindings;
      syncEntryWindowsPty(entry);
    },

    stash(terminalId, expectedSlotEl) {
      const entry = entries.get(terminalId);
      if (!entry || (expectedSlotEl && entry.slotEl !== expectedSlotEl)) return;
      // Pause ResizeObserver BEFORE moving into the 0x0 offscreen stash to avoid bogus 0x0 resizes.
      entry.resizeObserver?.disconnect();
      entry.attached = false;
      entry.slotEl = null;
      entry.bindings.onHoverPathLinkChange(false);
      entry.bindings.onTerminalFocusChange(false);
      entry.bindings = detachStashedBindings(entry.bindings);
      const stashContainer = getStashContainer();
      if (stashContainer) {
        stashContainer.appendChild(entry.instance.hostEl);
      } else {
        entry.instance.hostEl.parentNode?.removeChild(entry.instance.hostEl);
      }
    },

    dispose,

    disposeAll() {
      for (const entry of [...entries.values()]) {
        disposeRegistryEntry(entries, entry);
      }
      if (cachedStashContainer) {
        cachedStashContainer.remove();
        cachedStashContainer = null;
      }
    },

    has: (terminalId) => entries.has(terminalId),
    size: () => entries.size,
  };
}

export const terminalHostRegistry = createTerminalHostRegistry();

// Disposes one terminal's persistent xterm/DOM host entry when its session closes or is pruned.
export function disposeTerminalHost(terminalId: string): void {
  terminalHostRegistry.dispose(terminalId);
}

// Disposes every retained terminal DOM host entry (used during global teardown and test resets).
export function disposeAllTerminalHosts(): void {
  terminalHostRegistry.disposeAll();
}
