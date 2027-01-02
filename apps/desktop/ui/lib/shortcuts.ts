/**
 * Central scoped keyboard shortcut registry required by DESIGN.md.
 * Holds the single source of truth for shortcut metadata, derives the integrated terminal's
 * bubbled shortcut set, enforces IME composition safety, and dispatches `ShortcutId -> action`
 * bindings through one window listener with scope priority and unified modal-blocking support.
 */

import type { HostPlatform, ShortcutBindingOverride } from "@pamu/contracts";
import { useEffect, useRef } from "react";

export type ShortcutScope = "global" | "thread" | "composer";

export type ShortcutLabelKey =
  | "settings.shortcutNewThread"
  | "settings.shortcutSearchThreads"
  | "settings.shortcutPreviousThread"
  | "settings.shortcutNextThread"
  | "settings.shortcutNavigateThreadBack"
  | "settings.shortcutNavigateThreadForward"
  | "settings.shortcutToggleSidebar"
  | "settings.shortcutToggleSidePane"
  | "settings.shortcutReopenClosedSidePaneTab"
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
  | "settings.shortcutSubmitDiffReview";

export type ShortcutId =
  | "new-thread"
  | "search-threads"
  | "previous-thread"
  | "next-thread"
  | "navigate-thread-back"
  | "navigate-thread-forward"
  | "toggle-sidebar"
  | "toggle-side-pane"
  | "reopen-closed-side-pane-tab"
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
  | "submit-diff-review";

export interface ShortcutSpec {
  id: ShortcutId;
  labelKey: ShortcutLabelKey;
  key: string;
  requiresMod: boolean;
  requiresAlt?: boolean;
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

export type ShortcutOverridesMap = Readonly<
  Record<string, ShortcutBindingOverride | undefined>
>;

export type ShortcutCaptureResult =
  | { status: "ignore" }
  | { status: "cancel" }
  | { status: "error"; reason: "missing-modifier" | "reserved" }
  | { status: "captured"; binding: ShortcutBindingOverride };

export interface ShortcutDispatchContext {
  platform: HostPlatform;
  modalOpen: boolean;
  shortcutOverrides?: ShortcutOverridesMap;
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
    id: "previous-thread",
    labelKey: "settings.shortcutPreviousThread",
    key: "ArrowUp",
    requiresMod: true,
    requiresAlt: true,
    scope: "global",
  },
  {
    id: "next-thread",
    labelKey: "settings.shortcutNextThread",
    key: "ArrowDown",
    requiresMod: true,
    requiresAlt: true,
    scope: "global",
  },
  {
    id: "navigate-thread-back",
    labelKey: "settings.shortcutNavigateThreadBack",
    key: "[",
    requiresMod: true,
    scope: "global",
  },
  {
    id: "navigate-thread-forward",
    labelKey: "settings.shortcutNavigateThreadForward",
    key: "]",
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
    id: "reopen-closed-side-pane-tab",
    labelKey: "settings.shortcutReopenClosedSidePaneTab",
    key: "t",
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

// Returns whether `id` allows user keybinding overrides (`close-view` stays locked to Escape).
export function isShortcutRebindable(id: ShortcutId): boolean {
  return id !== "close-view";
}

// Merges a static shortcut spec with an optional user override map while keeping locked shortcuts unchanged.
export function resolveShortcutSpec(
  spec: ShortcutSpec,
  overrides?: ShortcutOverridesMap,
): ShortcutSpec {
  if (!isShortcutRebindable(spec.id)) return spec;
  const override = overrides?.[spec.id];
  if (!override) return spec;
  return {
    ...spec,
    key: override.key,
    requiresMod: override.requiresMod,
    requiresAlt: Boolean(override.requiresAlt),
    requiresShift: override.requiresShift,
  };
}

// Returns whether `id` currently has an active override differing from its default `APP_SHORTCUTS` chord.
export function isShortcutOverridden(
  id: ShortcutId,
  overrides?: ShortcutOverridesMap,
): boolean {
  if (!isShortcutRebindable(id)) return false;
  const override = overrides?.[id];
  if (!override) return false;
  const base = getShortcutSpec(id);
  return (
    override.key !== base.key ||
    override.requiresMod !== base.requiresMod ||
    Boolean(override.requiresAlt) !== Boolean(base.requiresAlt) ||
    Boolean(override.requiresShift) !== Boolean(base.requiresShift)
  );
}

const MODIFIER_ONLY_KEYS = new Set([
  "Shift",
  "Control",
  "Meta",
  "Alt",
  "OS",
  "Process",
  "Dead",
  "Unidentified",
]);

// Returns whether `key` is a function key (`F1`–`F12`) that may be bound without `Mod`.
function isFunctionKeyToken(key: string): boolean {
  if (!key.startsWith("F")) return false;
  const num = Number(key.slice(1));
  return Number.isInteger(num) && num >= 1 && num <= 12;
}

// Captures a validated shortcut override from a recording keydown event with IME, Escape, and OS-chord guards.
export function captureShortcutFromKeyboardEvent(
  event: KeyboardEvent,
  platform: HostPlatform,
  targetId: ShortcutId,
): ShortcutCaptureResult {
  if (isImeComposing(event) || MODIFIER_ONLY_KEYS.has(event.key)) {
    return { status: "ignore" };
  }
  const normalizedKey =
    event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (
    normalizedKey === "Escape" &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey
  ) {
    return { status: "cancel" };
  }
  if (normalizedKey === "Escape") {
    return { status: "error", reason: "reserved" };
  }
  if (event.altKey && normalizedKey.toLowerCase() === "f4") {
    return { status: "error", reason: "reserved" };
  }
  const modPressed = isModKeyPressed(event, platform);
  if (!modPressed && (event.altKey || !isFunctionKeyToken(normalizedKey))) {
    return { status: "error", reason: "missing-modifier" };
  }
  if (
    targetId !== "quit-app" &&
    modPressed &&
    !event.altKey &&
    !event.shiftKey &&
    normalizedKey === "q"
  ) {
    return { status: "error", reason: "reserved" };
  }
  return {
    status: "captured",
    binding: {
      key: normalizedKey,
      requiresMod: modPressed,
      requiresAlt: Boolean(event.altKey),
      requiresShift: Boolean(event.shiftKey),
    },
  };
}

// Finds another active shortcut on `platform` whose effective chord conflicts with `candidate`.
export function findShortcutConflict(
  targetId: ShortcutId,
  candidate: ShortcutBindingOverride,
  platform: HostPlatform,
  overrides?: ShortcutOverridesMap,
): ShortcutId | null {
  for (const spec of APP_SHORTCUTS) {
    if (spec.id === targetId) continue;
    if (spec.id === "quit-app" && platform === "windows") continue;
    const resolved = resolveShortcutSpec(spec, overrides);
    if (
      resolved.key === candidate.key &&
      resolved.requiresMod === candidate.requiresMod &&
      Boolean(resolved.requiresAlt) === Boolean(candidate.requiresAlt) &&
      Boolean(resolved.requiresShift) === Boolean(candidate.requiresShift)
    ) {
      return spec.id;
    }
  }
  return null;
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

// Formats a shortcut spec (with optional user overrides) into platform-conventional key labels for UI display.
export function formatShortcutKeys(
  spec: ShortcutSpec,
  platform: HostPlatform,
  overrides?: ShortcutOverridesMap,
): string[] {
  const resolved = resolveShortcutSpec(spec, overrides);
  const keyLabel =
    resolved.key === "Escape"
      ? "Esc"
      : resolved.key === "Enter"
        ? "↵"
        : resolved.key === "ArrowUp"
          ? "↑"
          : resolved.key === "ArrowDown"
            ? "↓"
            : resolved.key.length === 1
              ? resolved.key.toUpperCase()
              : resolved.key;
  const keys: string[] = [];
  if (resolved.requiresMod) {
    keys.push(platform === "macos" ? "⌘" : "Ctrl");
  }
  if (resolved.requiresAlt) {
    keys.push(platform === "macos" ? "⌥" : "Alt");
  }
  if (resolved.requiresShift) {
    keys.push(platform === "macos" ? "⇧" : "Shift");
  }
  keys.push(keyLabel);
  return keys;
}

// Formats a shortcut spec into a single platform-conventional display string (no separator on macOS, `+` elsewhere).
export function formatShortcutLabel(
  spec: ShortcutSpec,
  platform: HostPlatform,
  overrides?: ShortcutOverridesMap,
): string {
  const keys = formatShortcutKeys(spec, platform, overrides);
  return platform === "macos" ? keys.join("") : keys.join("+");
}

// Matches a keyboard event against the registered application shortcuts with optional user overrides.
export function matchAppShortcut(
  event: KeyboardEvent,
  platform: HostPlatform,
  overrides?: ShortcutOverridesMap,
): ShortcutId | null {
  if (isImeComposing(event)) return null;
  const modPressed = isModKeyPressed(event, platform);
  const normalizedKey =
    event.key.length === 1 ? event.key.toLowerCase() : event.key;

  for (const baseSpec of APP_SHORTCUTS) {
    const spec = resolveShortcutSpec(baseSpec, overrides);
    if (spec.requiresMod !== modPressed) continue;
    if (Boolean(spec.requiresAlt) !== event.altKey) continue;
    // Windows relies on Alt+F4 instead of Ctrl+Q to close or exit the window.
    if (spec.id === "quit-app" && platform === "windows") continue;
    if (event.repeat && spec.id !== "zoom-in" && spec.id !== "zoom-out") {
      continue;
    }
    // Allow Shift+`=` (`+`) to match default `zoom-in` on layouts where `+` requires Shift.
    if (
      spec.id === "zoom-in" &&
      spec.key === "=" &&
      !spec.requiresShift &&
      (normalizedKey === "=" || normalizedKey === "+")
    ) {
      return spec.id;
    }
    // Allow Shift+`/` on non-US keyboard layouts where `/` requires Shift.
    if (
      spec.id === "open-model-picker" &&
      spec.key === "/" &&
      !spec.requiresShift &&
      normalizedKey === "/"
    ) {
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
    const matched = matchAppShortcut(
      event,
      context.platform,
      context.shortcutOverrides,
    );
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
