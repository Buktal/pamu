/**
 * Selection-safe incremental prose reveal for streaming Markdown responses.
 * Applies `.pamu-stream-reveal-chunk[data-reveal-state="new"]` directly to newly mounted
 * prose block elements (`p`, `li`, `blockquote`, headings) without splitting or reparenting
 * React-owned DOM nodes, while skipping code blocks, tables, SVG diagrams, KaTeX math,
 * reduced-motion environments, and containers holding an active user text selection.
 */

import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { prefersReducedMotion } from "@/components/motion";

const EXCLUDED_TAG_NAMES = new Set(["PRE", "CODE", "TABLE", "SVG"]);
const PROSE_BLOCK_TAGS = new Set([
  "P",
  "LI",
  "BLOCKQUOTE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
]);
const REVEAL_SETTLE_MS = 340;
const STAGGER_STEP_MS = 28;
const MAX_STAGGER_MS = 112;

// Returns true when an element or any ancestor inside `root` is excluded (code, table, SVG, KaTeX, or opt-out).
export function isRevealExcludedNode(node: Node, root: HTMLElement): boolean {
  let current: Node | null = node;
  while (current && current !== root) {
    if (current.nodeType === 1) {
      const element = current as HTMLElement;
      if (EXCLUDED_TAG_NAMES.has(element.tagName.toUpperCase())) {
        return true;
      }
      if (
        element.classList.contains("katex") ||
        element.hasAttribute("data-stream-reveal-skip")
      ) {
        return true;
      }
    }
    current = current.parentNode;
  }
  return false;
}

// Returns true when the document currently holds a non-collapsed text selection overlapping `root`.
export function hasActiveSelectionInside(root: HTMLElement): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.getSelection !== "function"
  ) {
    return false;
  }
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return false;
  }
  if (selection.anchorNode && root.contains(selection.anchorNode)) {
    return true;
  }
  if (selection.focusNode && root.contains(selection.focusNode)) {
    return true;
  }
  for (let index = 0; index < selection.rangeCount; index += 1) {
    const range = selection.getRangeAt(index);
    if (
      root.contains(range.startContainer) ||
      root.contains(range.endContainer)
    ) {
      return true;
    }
  }
  return false;
}

// Walks descendant elements under `root` and collects eligible prose block elements.
function collectEligibleProseBlocks(root: HTMLElement): HTMLElement[] {
  const result: HTMLElement[] = [];
  const stack: Node[] = [];
  for (let i = root.childNodes.length - 1; i >= 0; i -= 1) {
    const child = root.childNodes[i];
    if (child) stack.push(child);
  }
  while (stack.length > 0) {
    const node = stack.pop();
    if (node?.nodeType !== 1) continue;
    const el = node as HTMLElement;
    const tag = el.tagName.toUpperCase();
    if (
      EXCLUDED_TAG_NAMES.has(tag) ||
      el.classList.contains("katex") ||
      el.hasAttribute("data-stream-reveal-skip")
    ) {
      continue;
    }
    if (PROSE_BLOCK_TAGS.has(tag)) {
      result.push(el);
    }
    for (let i = el.childNodes.length - 1; i >= 0; i -= 1) {
      const child = el.childNodes[i];
      if (child) stack.push(child);
    }
  }
  return result;
}

// Marks all existing prose blocks inside `root` as seen so initial content never flashes.
export function markExistingTextNodesSeen(
  root: HTMLElement,
  seenBlocks: WeakSet<HTMLElement>,
): void {
  for (const el of collectEligibleProseBlocks(root)) {
    seenBlocks.add(el);
  }
}

// Tags newly mounted prose blocks with reveal attributes without altering React-owned DOM structure.
export function applyIncrementalTextReveal(
  root: HTMLElement,
  seenBlocks: WeakSet<HTMLElement>,
): HTMLElement[] {
  const newlyMounted: HTMLElement[] = [];
  for (const el of collectEligibleProseBlocks(root)) {
    if (seenBlocks.has(el)) continue;
    seenBlocks.add(el);
    newlyMounted.push(el);
  }

  for (let index = 0; index < newlyMounted.length; index += 1) {
    const el = newlyMounted[index];
    if (!el) continue;
    el.classList.add("pamu-stream-reveal-chunk");
    el.setAttribute("data-reveal-state", "new");
    const delayMs = Math.min(index * STAGGER_STEP_MS, MAX_STAGGER_MS);
    if (delayMs > 0) {
      el.style.setProperty("--pamu-reveal-delay", `${delayMs}ms`);
    }
  }

  return newlyMounted;
}

// Applies 300ms opacity reveal to newly mounted streaming prose blocks while preserving React reconciliation and text selection.
export function useStreamingTextReveal(
  containerRef: RefObject<HTMLDivElement | null>,
  streaming: boolean,
  content: string,
): void {
  const seenBlocksRef = useRef<WeakSet<HTMLElement>>(new WeakSet());
  const initializedRef = useRef(false);
  const settleTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  useLayoutEffect(() => {
    const root = containerRef.current;
    if (!root) return;

    if (!streaming || prefersReducedMotion()) {
      markExistingTextNodesSeen(root, seenBlocksRef.current);
      initializedRef.current = true;
      return;
    }

    // Snapshot pre-populated blocks on first mount so historical content loaded mid-stream does not flash.
    if (!initializedRef.current && content.length > 0) {
      initializedRef.current = true;
      markExistingTextNodesSeen(root, seenBlocksRef.current);
      return;
    }
    initializedRef.current = true;

    if (hasActiveSelectionInside(root)) {
      return;
    }

    const revealed = applyIncrementalTextReveal(root, seenBlocksRef.current);
    if (revealed.length === 0) return;

    const timer = globalThis.setTimeout(() => {
      settleTimersRef.current.delete(timer);
      for (const el of revealed) {
        el.removeAttribute("data-reveal-state");
      }
    }, REVEAL_SETTLE_MS);
    settleTimersRef.current.add(timer);
  }, [containerRef, content, streaming]);

  // Clears pending reveal-state cleanup timers on unmount.
  useEffect(() => {
    const timers = settleTimersRef.current;
    return () => {
      for (const timer of timers) {
        globalThis.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);
}
