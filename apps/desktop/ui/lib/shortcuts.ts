/**
 * Central scoped keyboard shortcut registry required by DESIGN.md.
 * Holds the single source of truth for shortcut metadata, derives the integrated terminal's
 * bubbled shortcut set, enforces IME composition safety, and dispatches `ShortcutId -> action`
 * bindings through one window listener with scope priority and unified modal-blocking support.
 */

import type { HostPlatform } from "@pamu/contracts";
import { useEffect, useRef } from "react";

export type ShortcutScope = "global" | "thread" | "composer";

export type ShortcutLabelKey =
  | "settings.shortcutNewThread"
  | "settings.shortcutSearchThreads"
  | "settings.shortcutToggleSidebar"
  | "settings.shortcutToggleSidePane"
  | "settings.shortcutToggleTerminal"
  | "settings.shortcutFindInThread"
  | "settings.shortcutOpenModelPicker"
  | "settings.shortcutCycleReasoningEffort"
  | "settings.shortcutCyclePermissionMode"
  | "settings.shortcutZoomIn"
  | "settings.shortcutZoomOut"
  | "settings.shortcutZoomReset"
  | "settings.shortcutOpenSettings"
  | "settings.shortcutQuitApp"
  | "settings.shortcutCloseView"
  | "settings.shortcutSubmitDiffReview"
  | "settings.shortcutAddDiffComment";

export type ShortcutId =
  | "new-thread"
  | "search-threads"
  | "toggle-sidebar"
  | "toggle-side-pane"
  | "toggle-terminal"
  | "find-in-thread"
  | "open-model-picker"
  | "cycle-reasoning-effort"
  | "cycle-permission-mode"
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset"
  | "open-settings"
  | "quit-app"
  | "close-view"
  | "submit-diff-review"
  | "add-diff-comment";

export interface ShortcutSpec {
  id: ShortcutId;
  labelKey: ShortcutLabelKey;
  key: string;
  requiresMod: boolean;
  requiresShift?: boolean;
  scope: ShortcutScope;
  /** Whether the integrated terminal lets this chord bubble out to the app shortcut dispatcher. */
  bubbleFromTerminal?: boolean;
}

/** Return `false` to decline handling so lower-priority handlers in the stack may run. */
export type ShortcutHandler =
  | ((event: KeyboardEvent) => boolean | undefined)
  | ((event: KeyboardEvent) => void);

export interface RegisterShortcutOptions {
  scope?: ShortcutScope;
  priority?: number;
  allowWhenModalOpen?: boolean;
}

export interface ShortcutDispatchContext {
  platform: HostPlatform;
  modalOpen: boolean;
}

interface RegisteredShortcutEntry {
  token: number;
  id: ShortcutId;
  priority: number;
  allowWhenModalOpen: boolean;
  handler: ShortcutHandler;
}

export interface ShortcutRegistry {
  register: (
    id: ShortcutId,
    handler: ShortcutHandler,
    options?: RegisterShortcutOptions,
  ) => () => void;
  dispatch: (
    event: KeyboardEvent,
    context: ShortcutDispatchContext,
  ) => ShortcutId | null;
  attachWindowListener: (
    getContext: () => ShortcutDispatchContext,
  ) => () => void;
  clear: () => void;
}

const SCOPE_DEFAULT_PRIORITY: Record<ShortcutScope, number> = {
  global: 10,
  thread: 20,
  composer: 30,
};

// Single source of truth for registered application shortcuts.
export const APP_SHORTCUTS: readonly ShortcutSpec[] = [
  {
    id: "new-thread",
    labelKey: "settings.shortcutNewThread",
    key: "n",
    requiresMod: true,
    scope: "global",
  },
  {
    id: "search-threads",
    labelKey: "settings.shortcutSearchThreads",
    key: "k",
    requiresMod: true,
    scope: "global",
  },
  {
    id: "toggle-sidebar",
    labelKey: "settings.shortcutToggleSidebar",
    key: "b",
    requiresMod: true,
    scope: "global",
    bubbleFromTerminal: true,
  },
  {
    id: "toggle-side-pane",
    labelKey: "settings.shortcutToggleSidePane",
    key: "e",
    requiresMod: true,
    requiresShift: true,
    scope: "global",
    bubbleFromTerminal: true,
  },
  {
    id: "toggle-terminal",
    labelKey: "settings.shortcutToggleTerminal",
    key: "j",
    requiresMod: true,
    scope: "global",
    bubbleFromTerminal: true,
  },
  {
    id: "find-in-thread",
    labelKey: "settings.shortcutFindInThread",
    key: "f",
    requiresMod: true,
    scope: "thread",
  },
  {
    id: "open-model-picker",
    labelKey: "settings.shortcutOpenModelPicker",
    key: "/",
    requiresMod: true,
    scope: "composer",
  },
  {
    id: "cycle-reasoning-effort",
    labelKey: "settings.shortcutCycleReasoningEffort",
    key: "t",
    requiresMod: true,
    scope: "composer",
  },
  {
    id: "cycle-permission-mode",
    labelKey: "settings.shortcutCyclePermissionMode",
    key: "m",
    requiresMod: true,
    requiresShift: true,
    scope: "composer",
  },
  {
    id: "zoom-in",
    labelKey: "settings.shortcutZoomIn",
    key: "=",
    requiresMod: true,
    scope: "global",
    bubbleFromTerminal: true,
  },
  {
    id: "zoom-out",
    labelKey: "settings.shortcutZoomOut",
    key: "-",
    requiresMod: true,
    scope: "global",
    bubbleFromTerminal: true,
  },
  {
    id: "zoom-reset",
    labelKey: "settings.shortcutZoomReset",
    key: "0",
    requiresMod: true,
    scope: "global",
    bubbleFromTerminal: true,
  },
  {
    id: "open-settings",
    labelKey: "settings.shortcutOpenSettings",
    key: ",",
    requiresMod: true,
    scope: "global",
    bubbleFromTerminal: true,
  },
  {
    id: "quit-app",
    labelKey: "settings.shortcutQuitApp",
    key: "q",
    requiresMod: true,
    scope: "global",
    bubbleFromTerminal: true,
  },
  {
    id: "close-view",
    labelKey: "settings.shortcutCloseView",
    key: "Escape",
    requiresMod: false,
    scope: "global",
  },
  {
    id: "submit-diff-review",
    labelKey: "settings.shortcutSubmitDiffReview",
    key: "Enter",
    requiresMod: true,
    scope: "thread",
  },
  {
    id: "add-diff-comment",
    labelKey: "settings.shortcutAddDiffComment",
    key: "c",
    requiresMod: true,
    requiresShift: true,
    scope: "thread",
  },
];

// Platform-gated terminal bubbling: macOS Cmd avoids TTY Ctrl sequences; Win/Linux keep Ctrl+B/J for TTY apps and drop Ctrl+Q.
const MACOS_ONLY_TERMINAL_BUBBLED_SHORTCUTS: ReadonlySet<ShortcutId> = new Set([
  "toggle-sidebar",
  "toggle-terminal",
  "quit-app",
]);

const TERMINAL_BUBBLED_BY_PLATFORM: Record<
  HostPlatform,
  ReadonlySet<ShortcutId>
> = {
  macos: new Set(
    APP_SHORTCUTS.filter((spec) => spec.bubbleFromTerminal).map(
      (spec) => spec.id,
    ),
  ),
  windows: new Set(
    APP_SHORTCUTS.filter(
      (spec) =>
        spec.bubbleFromTerminal &&
        !MACOS_ONLY_TERMINAL_BUBBLED_SHORTCUTS.has(spec.id),
    ).map((spec) => spec.id),
  ),
  linux: new Set(
    APP_SHORTCUTS.filter(
      (spec) =>
        spec.bubbleFromTerminal &&
        !MACOS_ONLY_TERMINAL_BUBBLED_SHORTCUTS.has(spec.id),
    ).map((spec) => spec.id),
  ),
};

// Returns whether a shortcut chord bubbles out of integrated xterm.js viewports on the given platform.
export function shouldBubbleShortcutFromTerminal(
  id: ShortcutId,
  platform: HostPlatform,
): boolean {
  return TERMINAL_BUBBLED_BY_PLATFORM[platform].has(id);
}

// Returns the set of application shortcuts that bubble out of integrated xterm.js viewports on `platform`.
export function getTerminalBubbledShortcuts(
  platform: HostPlatform = "linux",
): ReadonlySet<ShortcutId> {
  return TERMINAL_BUBBLED_BY_PLATFORM[platform];
}

// Finds a registered shortcut specification by identifier.
export function getShortcutSpec(id: ShortcutId): ShortcutSpec {
  const spec = APP_SHORTCUTS.find((entry) => entry.id === id);
  if (!spec) {
    throw new Error(`Unknown shortcut id: ${id}`);
  }
  return spec;
}

// Detects active IME composition across WebView2, WKWebView, and WebKitGTK (`isComposing`, `keyCode === 229`, or `Process` key).
export function isImeComposing(
  event: Pick<KeyboardEvent, "isComposing" | "keyCode" | "key">,
): boolean {
  return event.isComposing || event.keyCode === 229 || event.key === "Process";
}

// Returns whether the platform primary shortcut modifier (Cmd on macOS, Ctrl elsewhere) is exclusively pressed.
export function isModKeyPressed(
  event: Pick<KeyboardEvent, "metaKey" | "ctrlKey">,
  platform: HostPlatform,
): boolean {
  return platform === "macos"
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

// Checks whether a keyboard event is an IME-safe platform Mod+Enter submit chord (Cmd+Enter on macOS, Ctrl+Enter elsewhere).
export function isModEnterSubmit(
  event: KeyboardEvent,
  platform: HostPlatform,
): boolean {
  if (isImeComposing(event) || event.altKey || event.key !== "Enter") {
    return false;
  }
  return isModKeyPressed(event, platform);
}

// Formats a shortcut spec into platform-conventional key labels for UI display.
export function formatShortcutKeys(
  spec: ShortcutSpec,
  platform: HostPlatform,
): string[] {
  const keyLabel =
    spec.key === "Escape"
      ? "Esc"
      : spec.key === "Enter"
        ? "↵"
        : spec.key.toUpperCase();
  const keys: string[] = [];
  if (spec.requiresMod) {
    keys.push(platform === "macos" ? "⌘" : "Ctrl");
  }
  if (spec.requiresShift) {
    keys.push(platform === "macos" ? "⇧" : "Shift");
  }
  keys.push(keyLabel);
  return keys;
}

// Formats a shortcut spec into a single platform-conventional display string (no separator on macOS, `+` elsewhere).
export function formatShortcutLabel(
  spec: ShortcutSpec,
  platform: HostPlatform,
): string {
  const keys = formatShortcutKeys(spec, platform);
  return platform === "macos" ? keys.join("") : keys.join("+");
}

// Matches a keyboard event against the registered application shortcuts.
export function matchAppShortcut(
  event: KeyboardEvent,
  platform: HostPlatform,
): ShortcutId | null {
  if (isImeComposing(event) || event.altKey) return null;
  const modPressed = isModKeyPressed(event, platform);
  const normalizedKey =
    event.key.length === 1 ? event.key.toLowerCase() : event.key;

  for (const spec of APP_SHORTCUTS) {
    if (spec.requiresMod !== modPressed) continue;
    // Windows relies on Alt+F4 instead of Ctrl+Q to close or exit the window.
    if (spec.id === "quit-app" && platform === "windows") continue;
    if (event.repeat && spec.id !== "zoom-in" && spec.id !== "zoom-out") {
      continue;
    }
    // Allow Shift+`=` (`+`) to match `zoom-in` on layouts where `+` requires Shift.
    if (
      spec.id === "zoom-in" &&
      (normalizedKey === "=" || normalizedKey === "+")
    ) {
      return spec.id;
    }
    // Allow Shift+`/` on non-US keyboard layouts where `/` requires Shift.
    if (spec.id === "open-model-picker" && normalizedKey === "/") {
      return spec.id;
    }
    if (Boolean(spec.requiresShift) !== event.shiftKey) continue;
    if (normalizedKey === spec.key) return spec.id;
  }
  return null;
}

// Creates an isolated scoped shortcut registry with priority ordering, LIFO tie-breaking, and modal gating.
export function createShortcutRegistry(): ShortcutRegistry {
  let nextToken = 0;
  const entriesById = new Map<ShortcutId, RegisteredShortcutEntry[]>();

  // Matches `event` and dispatches to registered handlers in descending priority / LIFO order.
  const dispatch = (
    event: KeyboardEvent,
    context: ShortcutDispatchContext,
  ): ShortcutId | null => {
    if (event.defaultPrevented) return null;
    const matched = matchAppShortcut(event, context.platform);
    if (!matched) return null;

    const list = entriesById.get(matched);
    if (!list || list.length === 0) return null;

    const ordered = [...list].sort((left, right) => {
      if (left.priority !== right.priority) {
        return right.priority - left.priority;
      }
      return right.token - left.token;
    });

    for (const entry of ordered) {
      if (context.modalOpen && !entry.allowWhenModalOpen) {
        continue;
      }
      const outcome = entry.handler(event);
      if (outcome !== false) {
        event.preventDefault();
        return matched;
      }
    }
    return null;
  };

  return {
    // Registers a handler for `id` and returns an idempotent disposer.
    register: (id, handler, options) => {
      const spec = getShortcutSpec(id);
      const scope = options?.scope ?? spec.scope;
      const priority = options?.priority ?? SCOPE_DEFAULT_PRIORITY[scope];
      const allowWhenModalOpen = options?.allowWhenModalOpen ?? false;
      nextToken += 1;
      const token = nextToken;
      const entry: RegisteredShortcutEntry = {
        token,
        id,
        priority,
        allowWhenModalOpen,
        handler,
      };
      const list = entriesById.get(id) ?? [];
      list.push(entry);
      entriesById.set(id, list);

      return () => {
        const current = entriesById.get(id);
        if (!current) return;
        const filtered = current.filter((item) => item.token !== token);
        if (filtered.length === 0) {
          entriesById.delete(id);
        } else {
          entriesById.set(id, filtered);
        }
      };
    },

    dispatch,

    // Attaches the single window-level `keydown` dispatcher and returns its cleanup function.
    attachWindowListener: (getContext) => {
      if (typeof window === "undefined") {
        return () => {};
      }
      // Delegates window keydown events through the scoped shortcut registry.
      const handleKeyDown = (event: KeyboardEvent) => {
        dispatch(event, getContext());
      };
      window.addEventListener("keydown", handleKeyDown);
      return () => window.removeEventListener("keydown", handleKeyDown);
    },

    // Clears every registered handler (primarily for test isolation).
    clear: () => {
      entriesById.clear();
    },
  };
}

/** Singleton application shortcut registry shared across shell, thread, and composer scopes. */
export const appShortcutRegistry = createShortcutRegistry();

// React hook binding a scoped shortcut handler to `appShortcutRegistry` without churning on handler identity changes.
export function useShortcut(
  id: ShortcutId,
  handler: ShortcutHandler,
  options?: RegisterShortcutOptions & { enabled?: boolean },
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const enabled = options?.enabled ?? true;
  const scope = options?.scope;
  const priority = options?.priority;
  const allowWhenModalOpen = options?.allowWhenModalOpen;

  useEffect(() => {
    if (!enabled) return;
    return appShortcutRegistry.register(
      id,
      (event) => handlerRef.current(event),
      { scope, priority, allowWhenModalOpen },
    );
  }, [allowWhenModalOpen, enabled, id, priority, scope]);
}
