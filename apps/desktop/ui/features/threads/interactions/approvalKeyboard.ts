/**
 * Pure keyboard focus-handoff and Escape dismissal gates for pending approval cards.
 * Ensures focus transfers cleanly from the exiting thread composer without stealing focus
 * from external inputs/terminals, and allows thread-stage Escape dismissal without
 * colliding with modals, popovers, IME composition, or external editors.
 */

export interface EscapeDismissApprovalContext {
  defaultPrevented: boolean;
  isComposing: boolean;
  submitting: boolean;
  blockingModalOpen: boolean;
  target?: EventTarget | null;
  composedPath?: readonly EventTarget[];
}

interface ElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => Element | null;
}

const POPOVER_SLOTS = new Set([
  "popover-content",
  "select-content",
  "dropdown-menu-content",
]);

const EXTERNAL_EDITABLE_SELECTOR =
  ".xterm, .cm-editor, [contenteditable='true']";
const COMPOSER_AREA_SELECTOR = '[data-testid="thread-composer-area"]';

// Reports whether an element belongs to an active text-entry or terminal control outside the thread composer.
function isExternalEditableElement(element: ElementLike | null): boolean {
  if (!element) return false;
  if (element.closest?.(COMPOSER_AREA_SELECTOR) !== null && element.closest) {
    return false;
  }
  const tag = element.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA") {
    return true;
  }
  if (element.isContentEditable) {
    return true;
  }
  return Boolean(element.closest?.(EXTERNAL_EDITABLE_SELECTOR));
}

// Reports whether the keyboard event path originates inside an open non-modal popover or menu.
function isInsideNonModalPopup(
  composedPath: readonly EventTarget[] | undefined,
): boolean {
  if (!composedPath) return false;
  return composedPath.some((node) => {
    if (!node || typeof node !== "object") return false;
    const slot = (node as { dataset?: { slot?: string } }).dataset?.slot;
    return typeof slot === "string" && POPOVER_SLOTS.has(slot);
  });
}

// Reports whether a newly mounted approval card should claim focus from `activeElement`.
export function shouldFocusApprovalCardOnMount(
  activeElement: Element | null,
  body: Element | null,
): boolean {
  if (!activeElement || activeElement === body) {
    return true;
  }
  return !isExternalEditableElement(activeElement as ElementLike);
}

// Pure thread-stage Escape-to-dismiss gate for pending approval cards.
export function shouldEscapeDismissApproval(
  context: EscapeDismissApprovalContext,
): boolean {
  if (
    context.defaultPrevented ||
    context.isComposing ||
    context.submitting ||
    context.blockingModalOpen
  ) {
    return false;
  }
  if (isInsideNonModalPopup(context.composedPath)) {
    return false;
  }
  const targetElement =
    context.target && typeof context.target === "object"
      ? (context.target as ElementLike)
      : null;
  return !isExternalEditableElement(targetElement);
}
