/**
 * Pure DOM text-selection inspector verifying that a single non-collapsed range lies strictly
 * inside `[data-conversation-selectable]`, excludes interactive endpoints, and stays within
 * one turn scope when scoped by `[data-turn-selectable-scope]`.
 */
import {
  SELECTION_QUOTE_SOURCE_KINDS,
  type SelectionQuoteSourceKind,
} from "./quotePromptFormat";

const SELECTABLE_SELECTOR = "[data-conversation-selectable]";
const EXCLUDED_ENDPOINT_SELECTOR =
  'button, a, input, textarea, [role="button"], [data-selection-ignore]';
const TURN_SCOPE_SELECTOR = "[data-turn-selectable-scope]";

export interface InspectedTextSelection {
  text: string;
  center: number;
  top: number;
  bottom: number;
  sourceKind: SelectionQuoteSourceKind;
  path?: string;
}

// Resolves the closest Element for either an Element or a text/comment Node.
function toElement(node: Node | null): Element | null {
  if (!node) return null;
  return node instanceof Element ? node : node.parentElement;
}

// Normalizes a `data-conversation-selectable` attribute into a supported source kind.
function parseSourceKind(raw: string | null): SelectionQuoteSourceKind {
  if (
    raw &&
    (SELECTION_QUOTE_SOURCE_KINDS as readonly string[]).includes(raw)
  ) {
    return raw as SelectionQuoteSourceKind;
  }
  return "assistant";
}

// Inspects the active browser selection inside `rootEl` and returns viewport anchor metadata or `null`.
export function inspectContainerTextSelection(
  rootEl: HTMLElement | null,
): InspectedTextSelection | null {
  if (
    !rootEl ||
    typeof window === "undefined" ||
    typeof window.getSelection !== "function"
  ) {
    return null;
  }
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) {
    return null;
  }
  const range = selection.getRangeAt(0);
  if (
    !rootEl.contains(range.startContainer) ||
    !rootEl.contains(range.endContainer)
  ) {
    return null;
  }
  const startEl = toElement(range.startContainer);
  const endEl = toElement(range.endContainer);
  if (!startEl || !endEl) return null;

  if (
    startEl.closest(EXCLUDED_ENDPOINT_SELECTOR) ||
    endEl.closest(EXCLUDED_ENDPOINT_SELECTOR)
  ) {
    return null;
  }
  const startSelectable = startEl.closest<HTMLElement>(SELECTABLE_SELECTOR);
  const endSelectable = endEl.closest<HTMLElement>(SELECTABLE_SELECTOR);
  if (!startSelectable || !endSelectable) return null;

  const startTurn = startEl.closest(TURN_SCOPE_SELECTOR);
  const endTurn = endEl.closest(TURN_SCOPE_SELECTOR);
  if (startTurn && endTurn && startTurn !== endTurn) {
    return null;
  }

  const text = selection.toString().trim();
  if (!text) return null;

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;

  const sourceKind = parseSourceKind(
    startSelectable.getAttribute("data-conversation-selectable"),
  );
  const path =
    startSelectable.getAttribute("data-selection-source-path")?.trim() ||
    undefined;

  return {
    text,
    center: rect.left + rect.width / 2,
    top: rect.top,
    bottom: rect.bottom,
    sourceKind,
    ...(path ? { path } : {}),
  };
}
