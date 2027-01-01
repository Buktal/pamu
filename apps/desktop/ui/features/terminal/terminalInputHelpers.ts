/**
 * Pure keyboard shortcut policy and safe external web-link validation for integrated terminal viewports.
 * Preserves CJK IME composition safety, releases focus on Shift+Escape, bubbles shell-level shortcuts
 * out of xterm.js, and maps Ctrl/Cmd+C (copy vs SIGINT) and Ctrl/Cmd+V (single paste) across platforms.
 */
import type { HostPlatform } from "@pamu/contracts";
import { classifyExternalUrl } from "@/lib/externalUrl";
import {
  getTerminalBubbledShortcuts,
  isImeComposing,
  isModKeyPressed,
  matchAppShortcut,
  type ShortcutOverridesMap,
} from "@/lib/shortcuts";

export interface TerminalKeyDecision {
  allowXterm: boolean;
  preventDefault: boolean;
  stopPropagation?: boolean;
  action:
    | "none"
    | "copy"
    | "paste"
    | "find"
    | "bubble-app-shortcut"
    | "escape-focus";
}

// Evaluates keyboard events inside xterm.js for IME safety, Shift+Escape focus escape, app shortcut bubbling, Mod+F find, Ctrl+C copy/SIGINT, and single Ctrl+V paste.
export function evaluateTerminalKeyEvent(params: {
  event: KeyboardEvent;
  platform: HostPlatform;
  hasSelection: boolean;
  modalOpen?: boolean;
  allowEscapeFocusInModal?: boolean;
  shortcutOverrides?: ShortcutOverridesMap;
}): TerminalKeyDecision {
  const {
    event,
    platform,
    hasSelection,
    modalOpen = false,
    allowEscapeFocusInModal = false,
    shortcutOverrides,
  } = params;
  if (isImeComposing(event)) {
    return { allowXterm: true, preventDefault: false, action: "none" };
  }

  // Only intercept custom actions on keydown; let keyup/keypress follow without duplicating actions.
  const isKeyDown = event.type === "keydown";
  const key = event.key.toLowerCase();

  // Shift+Escape: release keyboard focus from xterm.js unless an unowned blocking modal holds focus.
  if (
    (!modalOpen || allowEscapeFocusInModal) &&
    event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    key === "escape"
  ) {
    return {
      allowXterm: false,
      preventDefault: true,
      stopPropagation: true,
      action: isKeyDown ? "escape-focus" : "none",
    };
  }

  const matchedAppShortcut = matchAppShortcut(
    event,
    platform,
    shortcutOverrides,
  );
  if (
    matchedAppShortcut &&
    getTerminalBubbledShortcuts(platform).has(matchedAppShortcut)
  ) {
    return {
      allowXterm: false,
      preventDefault: false,
      action: "bubble-app-shortcut",
    };
  }

  // Mod+F (`find-in-thread`): open/focus in-terminal search unless a blocking modal dialog owns focus.
  if (!modalOpen && matchedAppShortcut === "find-in-thread") {
    return {
      allowXterm: false,
      preventDefault: true,
      action: isKeyDown ? "find" : "none",
    };
  }

  const modPressed = isModKeyPressed(event, platform);

  // Ctrl+C (or Cmd+C on macOS, or Ctrl+Shift+C): copy when text is selected, otherwise send SIGINT (\x03).
  if (modPressed && !event.altKey && key === "c") {
    if (event.shiftKey || hasSelection) {
      return {
        allowXterm: false,
        preventDefault: true,
        action: isKeyDown && hasSelection ? "copy" : "none",
      };
    }
    return { allowXterm: true, preventDefault: false, action: "none" };
  }

  // Ctrl+V (or Cmd+V on macOS, or Ctrl+Shift+V): suppress duplicate native paste and paste once via clipboard API.
  if (modPressed && !event.altKey && key === "v") {
    return {
      allowXterm: false,
      preventDefault: true,
      action: isKeyDown ? "paste" : "none",
    };
  }

  return { allowXterm: true, preventDefault: false, action: "none" };
}

// Routes clicked HTTP/HTTPS terminal links strictly through Pamu's validated external URL opener.
export async function openTerminalWebLink(
  uri: string,
  openUrl: (validatedUrl: string) => Promise<void>,
): Promise<boolean> {
  const classified = classifyExternalUrl(uri);
  if (
    classified.kind !== "allowed" ||
    (classified.protocol !== "http:" && classified.protocol !== "https:")
  ) {
    return false;
  }
  await openUrl(classified.url);
  return true;
}
