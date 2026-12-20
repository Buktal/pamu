/**
 * Selection-safe word/CJK-character streaming reveal for Streamdown Markdown responses.
 * Provides a per-message rehype plugin that wraps streaming prose units, inline code pills,
 * and list item markers with stable `data-pamu-reveal="new|settled"` attributes driven by CSS
 * `@starting-style` transitions while skipping code blocks, tables, SVG diagrams, and KaTeX math.
 */

import { type RefObject, useMemo, useRef } from "react";
import type { StreamdownProps } from "streamdown";
import { prefersReducedMotion } from "@/components/motion";

const EXCLUDED_TAG_NAMES = new Set(["PRE", "TABLE", "SVG"]);
const REVEAL_UNIT_PATTERN =
  /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|\S+|\s+/gu;
const STAGGER_STEP_MS = 22;
const MAX_STAGGER_MS = 132;

let pluginSequence = 0;

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

// Returns true when an element or any ancestor inside `root` is excluded (code, table, SVG, KaTeX, or opt-out).
export function isRevealExcludedNode(node: Node, root: HTMLElement): boolean {
  let current: Node | null = node;
  while (current && current !== root) {
    if (current.nodeType === 1) {
      const element = current as HTMLElement;
      const tag = element.tagName.toUpperCase();
      if (EXCLUDED_TAG_NAMES.has(tag) || tag === "CODE") {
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

// Segments a prose string into CJK single-character / Latin word / whitespace reveal tokens.
export function splitStreamingRevealUnits(text: string): string[] {
  return text.match(REVEAL_UNIT_PATTERN) ?? [];
}

// Checks whether a HAST element should be skipped from incremental reveal wrapping.
function isExcludedHastElement(node: HastNode): boolean {
  const tag = node.tagName?.toUpperCase();
  if (!tag) return false;
  if (EXCLUDED_TAG_NAMES.has(tag)) return true;
  const className = node.properties?.className;
  if (Array.isArray(className) && className.includes("katex")) return true;
  if (typeof className === "string" && className.includes("katex")) return true;
  return Boolean(node.properties?.["data-stream-reveal-skip"]);
}

interface RevealClockState {
  initialized: boolean;
  revealedUnits: number;
  streaming: boolean;
}

// Creates a uniquely-named rehype plugin that wraps streaming prose units, inline code, and list markers.
export function createStreamingRevealRehypePlugin(
  stateRef: RefObject<RevealClockState>,
  containerRef?: RefObject<HTMLDivElement | null>,
): NonNullable<StreamdownProps["rehypePlugins"]>[number] {
  const plugin = () => (tree: HastNode) => {
    const state = stateRef.current;
    if (!state.streaming || prefersReducedMotion()) return;
    if (
      containerRef?.current &&
      hasActiveSelectionInside(containerRef.current)
    ) {
      return;
    }

    let unitCursor = 0;
    let frameNewIndex = 0;
    const isInitialMount = !state.initialized;

    const nextRevealAttrs = (): {
      reveal: "new" | "settled";
      delayMs: number;
    } => {
      const currentUnit = unitCursor;
      unitCursor += 1;
      if (isInitialMount || currentUnit < state.revealedUnits) {
        return { reveal: "settled", delayMs: 0 };
      }
      const delayMs = Math.min(frameNewIndex * STAGGER_STEP_MS, MAX_STAGGER_MS);
      frameNewIndex += 1;
      return { reveal: "new", delayMs };
    };

    const visit = (node: HastNode) => {
      if (node.type === "element" && isExcludedHastElement(node)) {
        return;
      }
      if (node.type === "element" && node.tagName === "li") {
        const { reveal, delayMs } = nextRevealAttrs();
        node.properties = {
          ...(node.properties ?? {}),
          "data-pamu-reveal-marker": reveal,
          style: `${node.properties?.style ? `${String(node.properties.style)};` : ""}--pamu-reveal-marker-delay:${delayMs}ms`,
        };
      }
      if (
        node.type === "element" &&
        node.tagName === "code" &&
        !("data-block" in (node.properties ?? {}))
      ) {
        const { reveal, delayMs } = nextRevealAttrs();
        node.properties = {
          ...(node.properties ?? {}),
          "data-pamu-reveal": reveal,
          style: `${node.properties?.style ? `${String(node.properties.style)};` : ""}--pamu-reveal-delay:${delayMs}ms`,
        };
        return;
      }
      if (!Array.isArray(node.children) || node.children.length === 0) return;

      const nextChildren: HastNode[] = [];
      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string") {
          const units = splitStreamingRevealUnits(child.value);
          for (const unit of units) {
            if (/^\s+$/.test(unit)) {
              nextChildren.push({ type: "text", value: unit });
              continue;
            }
            const { reveal, delayMs } = nextRevealAttrs();
            nextChildren.push({
              type: "element",
              tagName: "span",
              properties: {
                "data-pamu-reveal": reveal,
                style: `--pamu-reveal-delay:${delayMs}ms`,
              },
              children: [{ type: "text", value: unit }],
            });
          }
          continue;
        }
        visit(child);
        nextChildren.push(child);
      }
      node.children = nextChildren;
    };

    visit(tree);
    state.initialized = true;
    state.revealedUnits = Math.max(state.revealedUnits, unitCursor);
  };

  Object.defineProperty(plugin, "name", {
    value: `pamuRevealRehype$${++pluginSequence}`,
  });
  return plugin as NonNullable<StreamdownProps["rehypePlugins"]>[number];
}

// Returns a referentially stable rehype plugin array enabling per-word/CJK-char streaming fade-in.
export function useStreamingRevealRehypePlugins(
  containerRef: RefObject<HTMLDivElement | null>,
  streaming: boolean,
  basePlugins: NonNullable<StreamdownProps["rehypePlugins"]>,
): NonNullable<StreamdownProps["rehypePlugins"]> {
  const stateRef = useRef<RevealClockState>({
    initialized: false,
    revealedUnits: 0,
    streaming,
  });
  stateRef.current.streaming = streaming;

  const revealPlugin = useMemo(
    () => createStreamingRevealRehypePlugin(stateRef, containerRef),
    [containerRef],
  );

  return useMemo(
    () => (streaming ? [...basePlugins, revealPlugin] : basePlugins),
    [basePlugins, revealPlugin, streaming],
  );
}
