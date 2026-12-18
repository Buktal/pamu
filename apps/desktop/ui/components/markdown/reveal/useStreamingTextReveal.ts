/**
 * Selection-safe incremental prose reveal for streaming Markdown responses.
 * Wraps only newly appended text tails in `.pamu-stream-reveal-chunk[data-reveal-state="new"]`
 * while skipping code blocks, tables, SVG diagrams, KaTeX math, reduced-motion environments,
 * and containers that currently hold an active user text selection.
 */

import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { prefersReducedMotion } from "@/components/motion";

const EXCLUDED_TAG_NAMES = new Set(["PRE", "CODE", "TABLE", "SVG"]);
const SHOW_TEXT_FILTER =
  typeof NodeFilter !== "undefined" ? NodeFilter.SHOW_TEXT : 4;
const REVEAL_SETTLE_MS = 340;
const STAGGER_STEP_MS = 28;
const MAX_STAGGER_MS = 112;

// Returns true when a text node sits inside an excluded block (code, table, SVG, KaTeX, or existing chunk).
export function isRevealExcludedNode(node: Node, root: HTMLElement): boolean {
  let current: Node | null = node.parentNode;
  while (current && current !== root) {
    if (current.nodeType === 1) {
      const element = current as HTMLElement;
      if (EXCLUDED_TAG_NAMES.has(element.tagName.toUpperCase())) {
        return true;
      }
      if (
        element.classList.contains("katex") ||
        element.classList.contains("pamu-stream-reveal-chunk") ||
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

// Snapshots current eligible text node lengths so pre-existing prose does not flash on first stream tick.
export function markExistingTextNodesSeen(
  root: HTMLElement,
  seenTextLengths: WeakMap<Text, number>,
): void {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, SHOW_TEXT_FILTER);
  let node = walker.nextNode();
  while (node) {
    const textNode = node as Text;
    if (!isRevealExcludedNode(textNode, root)) {
      seenTextLengths.set(textNode, textNode.data.length);
    }
    node = walker.nextNode();
  }
}

// Wraps newly appended eligible text tails inside reveal spans without touching settled text nodes.
export function applyIncrementalTextReveal(
  root: HTMLElement,
  seenTextLengths: WeakMap<Text, number>,
): HTMLSpanElement[] {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, SHOW_TEXT_FILTER);
  const targets: { node: Text; offset: number }[] = [];

  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    if (!isRevealExcludedNode(textNode, root)) {
      const length = textNode.data.length;
      const prevLength = seenTextLengths.get(textNode);
      if (prevLength === undefined) {
        if (textNode.data.trim().length > 0) {
          targets.push({ node: textNode, offset: 0 });
        } else {
          seenTextLengths.set(textNode, length);
        }
      } else if (length > prevLength) {
        const addedTail = textNode.data.slice(prevLength);
        if (addedTail.trim().length > 0) {
          targets.push({ node: textNode, offset: prevLength });
        } else {
          seenTextLengths.set(textNode, length);
        }
      }
    }
    current = walker.nextNode();
  }

  const createdSpans: HTMLSpanElement[] = [];
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    if (!target?.node.parentNode) continue;

    let revealNode = target.node;
    if (target.offset > 0 && target.offset < target.node.data.length) {
      revealNode = target.node.splitText(target.offset);
      seenTextLengths.set(target.node, target.offset);
    }

    const span = doc.createElement("span");
    span.className = "pamu-stream-reveal-chunk";
    span.setAttribute("data-reveal-state", "new");
    const delayMs = Math.min(index * STAGGER_STEP_MS, MAX_STAGGER_MS);
    if (delayMs > 0) {
      span.style.setProperty("--pamu-reveal-delay", `${delayMs}ms`);
    }

    revealNode.parentNode?.insertBefore(span, revealNode);
    span.appendChild(revealNode);
    seenTextLengths.set(revealNode, revealNode.data.length);
    createdSpans.push(span);
  }

  return createdSpans;
}

// Applies 300ms opacity reveal to newly streamed prose chunks while preserving text selection and reduced motion.
export function useStreamingTextReveal(
  containerRef: RefObject<HTMLDivElement | null>,
  streaming: boolean,
  content: string,
): void {
  const seenTextLengthsRef = useRef<WeakMap<Text, number>>(new WeakMap());
  const initializedRef = useRef(false);
  const settleTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  useLayoutEffect(() => {
    const root = containerRef.current;
    if (!root) return;

    if (!streaming || prefersReducedMotion()) {
      markExistingTextNodesSeen(root, seenTextLengthsRef.current);
      initializedRef.current = true;
      return;
    }

    // Snapshot pre-populated text on first mount so historical content loaded mid-stream does not flash.
    if (!initializedRef.current && content.length > 0) {
      initializedRef.current = true;
      markExistingTextNodesSeen(root, seenTextLengthsRef.current);
      return;
    }
    initializedRef.current = true;

    if (hasActiveSelectionInside(root)) {
      return;
    }

    const spans = applyIncrementalTextReveal(root, seenTextLengthsRef.current);
    if (spans.length === 0) return;

    const timer = globalThis.setTimeout(() => {
      settleTimersRef.current.delete(timer);
      for (const span of spans) {
        span.removeAttribute("data-reveal-state");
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
