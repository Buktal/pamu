/**
 * Pure keyboard shortcut policy and safe external web-link validation for integrated terminal viewports.
 * Preserves CJK IME composition safety, releases focus on Shift+Escape, bubbles shell-level shortcuts
 * out of xterm.js, and maps Ctrl/Cmd+C (copy vs SIGINT) and Ctrl/Cmd+V (single paste) across platforms.
 */
import { type HostPlatform, TERMINAL_MAX_WRITE_BYTES } from "@pamu/contracts";
import { classifyExternalUrl } from "@/lib/externalUrl";
import {
  getTerminalBubbledShortcuts,
  isImeComposing,
  isModKeyPressed,
  matchAppShortcut,
  type ShortcutOverridesMap,
} from "@/lib/shortcuts";

export const BRACKETED_PASTE_START = "\x1b[200~";
export const BRACKETED_PASTE_END = "\x1b[201~";

// Returns whether `data` is a single-byte interrupt control allowed through during snapshot replay.
export function isResyncPassthroughControl(data: string): boolean {
  return data === "\x03" || data === "\x04" || data === "\x1a";
}

// Returns whether `data` immediately aborts any in-flight chunked paste queue (`Ctrl+C` or `Ctrl+D`).
export function isPasteAbortControl(data: string): boolean {
  return data === "\x03" || data === "\x04";
}

// Returns the UTF-8 byte length of a single Unicode code point.
function utf8BytesForCodePoint(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

// Measures the exclusive end index of a VT escape sequence beginning at `escIndex`.
function measureEscapeSequenceEnd(data: string, escIndex: number): number {
  const len = data.length;
  if (escIndex + 1 >= len) return len + 1;
  const next = data.charCodeAt(escIndex + 1);
  // CSI: ESC [ <params 0x30-0x3f>* <intermediates 0x20-0x2f>* <final 0x40-0x7e>
  if (next === 0x5b) {
    let i = escIndex + 2;
    while (i < len && data.charCodeAt(i) >= 0x30 && data.charCodeAt(i) <= 0x3f)
      i += 1;
    while (i < len && data.charCodeAt(i) >= 0x20 && data.charCodeAt(i) <= 0x2f)
      i += 1;
    return i < len && data.charCodeAt(i) >= 0x40 && data.charCodeAt(i) <= 0x7e
      ? i + 1
      : len + 1;
  }
  // OSC (']'), DCS ('P'), SOS ('X'), PM ('^'), APC ('_'): terminated by BEL or ST (ESC \).
  if (
    next === 0x5d ||
    next === 0x50 ||
    next === 0x58 ||
    next === 0x5e ||
    next === 0x5f
  ) {
    for (let i = escIndex + 2; i < len; i += 1) {
      const ch = data.charCodeAt(i);
      if (ch === 0x07) return i + 1;
      if (ch === 0x1b && i + 1 < len && data.charCodeAt(i + 1) === 0x5c) {
        return i + 2;
      }
    }
    return len + 1;
  }
  // SS3 ('O'): ESC O <final>
  if (next === 0x4f) {
    return escIndex + 2 < len ? escIndex + 3 : len + 1;
  }
  // nF escape sequence: ESC <intermediates 0x20-0x2f>+ <final 0x30-0x7e>
  if (next >= 0x20 && next <= 0x2f) {
    let i = escIndex + 2;
    while (i < len && data.charCodeAt(i) >= 0x20 && data.charCodeAt(i) <= 0x2f)
      i += 1;
    return i < len ? i + 1 : len + 1;
  }
  return escIndex + 2;
}

// Adjusts a UTF-8 cut offset backward if an ESC/VT escape sequence would otherwise be split mid-sequence.
function alignChunkEndForEscapes(
  data: string,
  start: number,
  rawEnd: number,
): number {
  let pos = start;
  while (pos < rawEnd) {
    const esc = data.indexOf("\x1b", pos);
    if (esc === -1 || esc >= rawEnd) break;
    const seqEnd = measureEscapeSequenceEnd(data, esc);
    if (seqEnd > rawEnd) {
      return esc > start ? esc : rawEnd;
    }
    pos = seqEnd;
  }
  return rawEnd;
}

// Splits `data` into ordered chunks each <= `maxChunkBytes` UTF-8 bytes without breaking codepoints or ESC sequences.
export function sliceTerminalInputChunks(
  data: string,
  maxChunkBytes: number = TERMINAL_MAX_WRITE_BYTES,
): string[] {
  if (!data) return [];
  const limit = Math.max(4, Math.floor(maxChunkBytes));
  // Fast path: worst-case UTF-8 expansion is 3 bytes per UTF-16 unit (4 bytes per surrogate pair = 2/unit).
  if (data.length * 3 <= limit) {
    return [data];
  }

  const chunks: string[] = [];
  let start = 0;
  while (start < data.length) {
    let end = start;
    let bytes = 0;
    while (end < data.length) {
      const cp = data.codePointAt(end) ?? 0;
      const step = cp > 0xffff ? 2 : 1;
      const cpBytes = utf8BytesForCodePoint(cp);
      if (bytes + cpBytes > limit) break;
      bytes += cpBytes;
      end += step;
    }
    if (end === start) {
      const cp = data.codePointAt(start) ?? 0;
      end = start + (cp > 0xffff ? 2 : 1);
    }
    const safeEnd =
      end < data.length ? alignChunkEndForEscapes(data, start, end) : end;
    chunks.push(data.slice(start, safeEnd));
    start = safeEnd;
  }
  return chunks;
}

// Updates whether the remote terminal currently has an unclosed bracketed paste open after sending `chunk`.
function nextBracketedPasteState(current: boolean, chunk: string): boolean {
  const lastOpen = chunk.lastIndexOf(BRACKETED_PASTE_START);
  const lastClose = chunk.lastIndexOf(BRACKETED_PASTE_END);
  if (lastOpen === -1 && lastClose === -1) return current;
  return lastOpen > lastClose;
}

/**
 * Serialized terminal stdin write queue enforcing <= 64 KiB UTF-8/ESC-safe chunks and immediate
 * `Ctrl+C`/`Ctrl+D` queue abort with automatic `\x1b[201~` closure when aborting a bracketed paste.
 */
export class TerminalInputWriteQueue {
  private readonly queue: string[] = [];
  private inFlight = false;
  private inBracketedPaste = false;
  private generation = 0;

  constructor(
    private readonly sendChunk: (chunk: string) => Promise<void>,
    private readonly onError?: (error: unknown) => void,
    private readonly maxChunkBytes: number = TERMINAL_MAX_WRITE_BYTES,
  ) {}

  // Enqueues `data` for serialized chunked delivery; Ctrl+C/Ctrl+D aborts pending chunks immediately.
  public enqueue(data: string): void {
    if (!data) return;
    if (isPasteAbortControl(data)) {
      this.queue.length = 0;
      if (this.inBracketedPaste) {
        this.queue.push(BRACKETED_PASTE_END);
      }
      this.queue.push(data);
      this.pump();
      return;
    }
    for (const chunk of sliceTerminalInputChunks(data, this.maxChunkBytes)) {
      this.queue.push(chunk);
    }
    this.pump();
  }

  // Drops all queued chunks and invalidates any in-flight continuation (called on attach/detach/dispose).
  public reset(): void {
    this.generation += 1;
    this.queue.length = 0;
    this.inFlight = false;
    this.inBracketedPaste = false;
  }

  // Dispatches queued chunks one at a time in strict FIFO order.
  private pump(): void {
    if (this.inFlight || this.queue.length === 0) return;
    const chunk = this.queue.shift();
    if (!chunk) return;
    const gen = this.generation;
    this.inFlight = true;
    this.inBracketedPaste = nextBracketedPasteState(
      this.inBracketedPaste,
      chunk,
    );

    void this.sendChunk(chunk)
      .catch((error) => {
        if (gen !== this.generation) return;
        // Stop draining remaining chunks after a transport error to avoid error floods.
        this.queue.length = 0;
        this.inBracketedPaste = false;
        this.onError?.(error);
      })
      .finally(() => {
        if (gen !== this.generation) return;
        this.inFlight = false;
        this.pump();
      });
  }
}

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
    getTerminalBubbledShortcuts(platform, shortcutOverrides).has(
      matchedAppShortcut,
    )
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
