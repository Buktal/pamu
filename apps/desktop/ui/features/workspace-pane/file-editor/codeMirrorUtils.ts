/**
 * Pure CodeMirror 6 keyboard-shortcut and DOM focus utilities kept free of CodeMirror runtime imports
 * so shared shell listeners (such as thread Mod+F search) and unit tests never pull CM6 into the main bundle.
 */
import type { HostPlatform } from "@pamu/contracts";
import { isImeComposing, isModKeyPressed } from "@/lib/shortcuts";

/** DOM attribute marking mounted CodeMirror 6 editor host containers. */
export const CODE_EDITOR_DATA_ATTR = "data-code-editor";

export interface CodeEditorKeydownParams {
  event: KeyboardEvent;
  platform: HostPlatform;
  onSave: () => void;
  onOpenFind: () => void;
}

// Checks whether the platform primary modifier (Cmd on macOS, Ctrl on Windows/Linux) is held alone.
function isPlatformModOnly(
  event: KeyboardEvent,
  platform: HostPlatform,
): boolean {
  if (event.altKey || event.shiftKey) return false;
  return isModKeyPressed(event, platform);
}

// Handles IME-safe Mod+S and Mod+F inside CodeMirror 6; returns true when CM6's own keymaps should skip the event.
export function handleCodeEditorKeydown({
  event,
  platform,
  onSave,
  onOpenFind,
}: CodeEditorKeydownParams): boolean {
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const isModChord = isPlatformModOnly(event, platform);

  if (isImeComposing(event)) {
    // Returning true from CodeMirror domEventHandlers prevents CM6 keymaps (like Mod+F search)
    // from firing while intentionally NOT calling preventDefault so CJK IME composition proceeds undisturbed.
    return isModChord && (key === "s" || key === "f");
  }

  if (!isModChord) {
    return false;
  }

  if (key === "s") {
    event.preventDefault();
    event.stopPropagation();
    onSave();
    return true;
  }

  if (key === "f") {
    event.preventDefault();
    event.stopPropagation();
    onOpenFind();
    return true;
  }

  return false;
}

// Returns whether a DOM event target resides inside a mounted CodeMirror 6 editor container.
export function isTargetInsideCodeEditor(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as { closest?: (selector: string) => unknown };
  if (typeof element.closest === "function") {
    return Boolean(element.closest(`[${CODE_EDITOR_DATA_ATTR}="true"]`));
  }
  return false;
}
