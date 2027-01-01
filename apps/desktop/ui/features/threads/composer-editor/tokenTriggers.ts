/**
 * Pure trigger extraction, token reconciliation, keyboard wrap-navigation, IME submit gating,
 * and workspace drag-drop path resolution shared across `@` references and `/` slash commands.
 */
import type {
  ComposerSendKey,
  HostPlatform,
  WorkspaceReference,
} from "@pamu/contracts";
import { isModKeyPressed } from "@/lib/shortcuts";

export type ComposerTokenTrigger = "@" | "/" | "$";

export interface ActiveComposerTrigger {
  trigger: ComposerTokenTrigger;
  query: string;
}

export interface ComposerTextSelectionSnapshot {
  cursorOffset: number;
  nodeKey: string;
  text: string;
  textBeforeCursor: string;
}

export interface ActiveComposerTokenSnapshot extends ActiveComposerTrigger {
  nodeKey: string;
  tokenStart: number;
  tokenEnd: number;
  tokenText: string;
}

export interface ComposerEnterSubmitOptions {
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  popoverOpen?: boolean;
  hasContent: boolean;
  sendKey?: ComposerSendKey;
  platform?: HostPlatform;
}

// Triggers `@` at line start, after whitespace, or immediately after CJK characters/punctuation,
// while naturally exempting email local-parts (`[A-Za-z0-9._%+-]@example.com`).
const ACTIVE_MENTION_TRIGGER_RE =
  /(^|[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef])(@)([^\s@]*)$/u;

// Triggers `/` at start of input or start of a line for the slash command panel.
const ACTIVE_SLASH_TRIGGER_RE = /(^|\n)(\/)([^\s/]*)$/;

// Triggers `$` (plus Chinese IME currency aliases `¥`/`￥`) at line start, after whitespace,
// or after CJK characters/punctuation for skill selection. Rejects numeric currency patterns
// (`$5`, `$100`, `¥50`, `$0.99`) by requiring the query to be empty or start with ASCII letter/underscore.
const ACTIVE_SKILL_TRIGGER_RE =
  /(^|[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef])([$¥￥])([A-Za-z_][A-Za-z0-9._-]*|)$/u;

// Triggers mid-prompt `/` for skill completion strictly after whitespace or CJK text/punctuation,
// avoiding paths (`/usr/bin`, `./foo`), URLs (`https://`), and already-completed slash commands.
const ACTIVE_MID_PROMPT_SLASH_SKILL_RE =
  /([\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef])(\/)([A-Za-z0-9_-]*)$/u;
// Matches a `/` skill trigger positioned at the start of paragraph 2+ or immediately after a soft LineBreakNode.
const ACTIVE_NON_FIRST_LINE_START_SLASH_SKILL_RE = /^\/([A-Za-z0-9_-]*)$/;

// Extracts an active `@` workspace mention trigger from text immediately preceding the caret.
export function extractActiveMentionTrigger(
  textBeforeCursor: string,
): ActiveComposerTrigger | null {
  const match = ACTIVE_MENTION_TRIGGER_RE.exec(textBeforeCursor);
  if (!match) return null;
  return {
    trigger: "@",
    query: match[3] ?? "",
  };
}

// Extracts an active `/` slash command trigger from text immediately preceding the caret.
export function extractActiveSlashTrigger(
  textBeforeCursor: string,
): ActiveComposerTrigger | null {
  const match = ACTIVE_SLASH_TRIGGER_RE.exec(textBeforeCursor);
  if (!match) return null;
  return {
    trigger: "/",
    query: match[3] ?? "",
  };
}

// Detects whether a candidate `$` closes an earlier inline math delimiter (`$x+y$`) on the same line.
function isClosingInlineMathDollar(
  textBeforeCursor: string,
  triggerOffset: number,
): boolean {
  const lineStart = textBeforeCursor.lastIndexOf("\n") + 1;
  const beforeOnLine = textBeforeCursor.slice(lineStart, triggerOffset);
  let unescapedCount = 0;
  let lastDollarIdx = -1;
  for (let idx = 0; idx < beforeOnLine.length; idx += 1) {
    if (beforeOnLine[idx] === "$" && beforeOnLine[idx - 1] !== "\\") {
      unescapedCount += 1;
      lastDollarIdx = idx;
    }
  }
  if (unescapedCount % 2 === 0 || lastDollarIdx < 0) return false;
  const between = beforeOnLine.slice(lastDollarIdx + 1);
  return between.length > 0 && !/^\s|\s$/.test(between);
}

// Extracts an active `$` skill trigger while rejecting numeric currency strings (`$5`), mid-word `$`, and closing inline math (`$x+y$`).
export function extractActiveSkillTrigger(
  textBeforeCursor: string,
): ActiveComposerTrigger | null {
  const match = ACTIVE_SKILL_TRIGGER_RE.exec(textBeforeCursor);
  if (!match) return null;
  const query = match[3] ?? "";
  const triggerOffset = textBeforeCursor.length - query.length - 1;
  if (
    match[2] === "$" &&
    isClosingInlineMathDollar(textBeforeCursor, triggerOffset)
  ) {
    return null;
  }
  return {
    trigger: "$",
    query,
  };
}

// Extracts a mid-prompt or non-first-line-start `/` skill trigger (never inside URLs or file paths).
export function extractMidPromptSlashSkillTrigger(
  textBeforeCursor: string,
  isAtNonFirstLineStart = false,
): ActiveComposerTrigger | null {
  const match = ACTIVE_MID_PROMPT_SLASH_SKILL_RE.exec(textBeforeCursor);
  if (match) {
    return {
      trigger: "/",
      query: match[3] ?? "",
    };
  }
  if (isAtNonFirstLineStart) {
    const lineStartMatch =
      ACTIVE_NON_FIRST_LINE_START_SLASH_SKILL_RE.exec(textBeforeCursor);
    if (lineStartMatch) {
      return {
        trigger: "/",
        query: lineStartMatch[1] ?? "",
      };
    }
  }
  return null;
}

// Extracts the active token trigger for the requested trigger kinds from text before the caret.
export function extractActiveComposerTrigger(
  textBeforeCursor: string,
  enabledTriggers: readonly ComposerTokenTrigger[] = ["@"],
): ActiveComposerTrigger | null {
  if (enabledTriggers.includes("@")) {
    const mention = extractActiveMentionTrigger(textBeforeCursor);
    if (mention) return mention;
  }
  if (enabledTriggers.includes("/")) {
    const slash = extractActiveSlashTrigger(textBeforeCursor);
    if (slash) return slash;
  }
  if (enabledTriggers.includes("$")) {
    const skill = extractActiveSkillTrigger(textBeforeCursor);
    if (skill) return skill;
  }
  return null;
}

// Builds a stable dismissal/identity signature for an active token snapshot.
export function getComposerTriggerSignature(
  snapshot: ActiveComposerTokenSnapshot | null,
): string | null {
  if (!snapshot) return null;
  return `${snapshot.nodeKey}:${snapshot.tokenStart}:${snapshot.trigger}:${snapshot.query}`;
}

// Checks whether the caret offset remains inside an active token after its trigger character.
function isCaretInsideToken(
  snapshot: ActiveComposerTokenSnapshot,
  cursorOffset: number,
): boolean {
  return (
    cursorOffset >= snapshot.tokenStart + 1 && cursorOffset <= snapshot.tokenEnd
  );
}

// Creates an active token snapshot from the current text selection when a trigger matches.
export function createActiveTokenSnapshot(
  selection: ComposerTextSelectionSnapshot,
  enabledTriggers: readonly ComposerTokenTrigger[] = ["@"],
): ActiveComposerTokenSnapshot | null {
  const active = extractActiveComposerTrigger(
    selection.textBeforeCursor,
    enabledTriggers,
  );
  if (!active) return null;
  const tokenStart = selection.cursorOffset - active.query.length - 1;
  const tokenEnd = selection.cursorOffset;
  return {
    ...active,
    nodeKey: selection.nodeKey,
    tokenStart,
    tokenEnd,
    tokenText: selection.text.slice(tokenStart, tokenEnd),
  };
}

// Reconciles the previous token snapshot on selection-only updates so ArrowLeft/ArrowRight
// inside an unchanged token does not reset query filtering or virtualized selection.
export function reconcileActiveTokenSnapshot(
  previous: ActiveComposerTokenSnapshot | null,
  selection: ComposerTextSelectionSnapshot,
  selectionOnly: boolean,
  enabledTriggers: readonly ComposerTokenTrigger[] = ["@"],
): ActiveComposerTokenSnapshot | null {
  if (!selectionOnly || !previous) {
    return createActiveTokenSnapshot(selection, enabledTriggers);
  }
  if (previous.nodeKey !== selection.nodeKey) {
    return null;
  }
  const currentText = selection.text.slice(
    previous.tokenStart,
    previous.tokenEnd,
  );
  if (currentText !== previous.tokenText) {
    return createActiveTokenSnapshot(selection, enabledTriggers);
  }
  if (!isCaretInsideToken(previous, selection.cursorOffset)) {
    return null;
  }
  return previous;
}

// Computes the character range inside the active TextNode to replace when committing a popover item.
export function getTokenReplacementRange(
  snapshot: ActiveComposerTokenSnapshot | null,
  selection: ComposerTextSelectionSnapshot,
): { start: number; end: number } | null {
  if (
    !snapshot ||
    snapshot.nodeKey !== selection.nodeKey ||
    !isCaretInsideToken(snapshot, selection.cursorOffset) ||
    selection.text.slice(snapshot.tokenStart, snapshot.tokenEnd) !==
      snapshot.tokenText
  ) {
    return null;
  }
  return { start: snapshot.tokenStart, end: snapshot.tokenEnd };
}

// Computes wrap-around keyboard navigation index for composer token popovers.
export function getWrappedPopoverIndex(
  currentIndex: number,
  delta: number,
  itemCount: number,
): number {
  if (itemCount <= 0) return 0;
  return (currentIndex + delta + itemCount) % itemCount;
}

// Freezes `@`/`/` popover query recalculation during CJK IME composition to avoid transient pinyin flicker.
export function shouldFreezeTriggerWhileComposing(
  isComposing: boolean,
): boolean {
  return isComposing;
}

// Decides whether Enter should submit the composer turn according to `sendKey` (`enter` or `mod_enter`).
export function shouldSubmitComposerEnter(
  options: ComposerEnterSubmitOptions,
): boolean {
  if (
    options.isComposing ||
    options.popoverOpen ||
    options.altKey ||
    !options.hasContent
  ) {
    return false;
  }
  const sendKey = options.sendKey ?? "enter";
  if (sendKey === "mod_enter") {
    if (options.shiftKey) return false;
    return isModKeyPressed(
      { metaKey: Boolean(options.metaKey), ctrlKey: Boolean(options.ctrlKey) },
      options.platform ?? "linux",
    );
  }
  if (options.shiftKey || options.ctrlKey || options.metaKey) {
    return false;
  }
  return true;
}

// Decides whether Enter should trigger interrupt-and-send-now (`Mod+Enter` in enter mode, `Mod+Shift+Enter` in mod_enter mode).
export function shouldInterruptSubmitComposerEnter(
  options: ComposerEnterSubmitOptions,
): boolean {
  if (
    options.isComposing ||
    options.popoverOpen ||
    options.altKey ||
    !options.hasContent
  ) {
    return false;
  }
  const modPressed = isModKeyPressed(
    { metaKey: Boolean(options.metaKey), ctrlKey: Boolean(options.ctrlKey) },
    options.platform ?? "linux",
  );
  if (!modPressed) return false;
  const sendKey = options.sendKey ?? "enter";
  return sendKey === "mod_enter"
    ? Boolean(options.shiftKey)
    : !options.shiftKey;
}

// Strips `file://` URI wrappers and decodes percent-encoded host paths from drag-and-drop payloads.
function decodeDroppedPathCandidate(raw: string): string {
  const trimmed = raw.trim().replace(/^["']|["']$/g, "");
  if (!trimmed.toLowerCase().startsWith("file://")) {
    return trimmed;
  }
  try {
    const url = new URL(trimmed);
    let pathname = decodeURIComponent(url.pathname);
    // Windows file URIs look like `file:///C:/repo/src/main.rs` -> strip leading slash before drive letter.
    if (/^\/[A-Za-z]:/.test(pathname)) {
      pathname = pathname.slice(1);
    }
    return pathname;
  } catch {
    return trimmed;
  }
}

// Normalizes a filesystem path to forward slashes without trailing separators for prefix comparison.
function normalizeComparablePath(rawPath: string): {
  display: string;
  comparable: string;
} {
  const forward = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const isWindowsDrive = /^[A-Za-z]:/.test(forward);
  return {
    display: forward,
    comparable: isWindowsDrive ? forward.toLowerCase() : forward,
  };
}

// Converts dropped absolute or workspace-relative file/directory paths that reside inside `workspacePath`
// into candidate `WorkspaceReference` entries for pre-insertion validation.
export function resolveDroppedWorkspacePaths(
  rawPaths: readonly string[],
  workspacePath: string | null,
): WorkspaceReference[] {
  if (!workspacePath || workspacePath.trim().length === 0) {
    return [];
  }
  const rootNorm = normalizeComparablePath(workspacePath.trim());
  if (!rootNorm.comparable) return [];

  const resolved: WorkspaceReference[] = [];
  const seen = new Set<string>();

  for (const rawItem of rawPaths) {
    const decoded = decodeDroppedPathCandidate(rawItem);
    if (!decoded) continue;
    const candidateNorm = normalizeComparablePath(decoded);
    const prefix = `${rootNorm.comparable}/`;
    if (!candidateNorm.comparable.startsWith(prefix)) {
      continue;
    }
    const relativePath = candidateNorm.display.slice(
      rootNorm.display.length + 1,
    );
    if (
      !relativePath ||
      relativePath
        .split("/")
        .some((segment) => segment === ".." || segment === ".git")
    ) {
      continue;
    }
    if (seen.has(relativePath)) continue;
    seen.add(relativePath);

    const segments = relativePath.split("/").filter(Boolean);
    const label = segments[segments.length - 1] ?? relativePath;
    const kind =
      rawItem.trim().endsWith("/") || rawItem.trim().endsWith("\\")
        ? "directory"
        : "file";
    resolved.push({ relativePath, label, kind });
  }

  return resolved;
}
