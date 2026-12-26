/**
 * Scroll-following and vertical-overflow measurement hooks shared across turn work views.
 * Extracted into a dedicated `.ts` module so React view components declare zero top-level hooks.
 */

import { useLayoutEffect, useRef, useState, type WheelEvent } from "react";
import {
  computeNextAnchorOnScroll,
  type ScrollMetrics,
} from "@/features/threads/timeline/scrollAnchor";

interface AnsiScrollFollowState {
  following: boolean;
  lastScrollTop: number;
}

/** Bottom tolerance in CSS pixels for treating an ANSI output container as scrolled to bottom. */
const ANSI_BOTTOM_THRESHOLD_PX = 16;

// Computes the next bottom-following state for an ANSI output box using the shared stick-to-bottom anchor rule.
export function computeAnsiScrollFollow(
  previous: AnsiScrollFollowState,
  metrics: ScrollMetrics,
): AnsiScrollFollowState {
  const next = computeNextAnchorOnScroll(
    {
      pinnedToBottom: previous.following,
      scrollTop: previous.lastScrollTop,
    },
    metrics,
    null,
    ANSI_BOTTOM_THRESHOLD_PX,
  );
  return {
    following: next.pinnedToBottom,
    lastScrollTop: next.scrollTop,
  };
}

// Keeps a streaming (or tail-pinned terminal) viewport following its bottom while freezing on upward user scroll.
export function useStreamingAutoScroll<T extends HTMLElement = HTMLDivElement>(
  streaming: boolean,
  contentDependency: unknown,
  pinToBottomWhenInactive = false,
) {
  const scrollRef = useRef<T | null>(null);
  const followRef = useRef({ following: true, lastScrollTop: 0 });
  const wasStreamingRef = useRef(streaming);

  useLayoutEffect(() => {
    void contentDependency;
    if (streaming && !wasStreamingRef.current) {
      followRef.current = { following: true, lastScrollTop: 0 };
    }
    wasStreamingRef.current = streaming;
    if (!streaming && !pinToBottomWhenInactive) return;
    const node = scrollRef.current;
    if (!node || !followRef.current.following) return;
    node.scrollTop = node.scrollHeight;
    followRef.current = { following: true, lastScrollTop: node.scrollTop };
  }, [contentDependency, pinToBottomWhenInactive, streaming]);

  const handleWheel = (event: WheelEvent<T>) => {
    if (event.deltaY < 0 && followRef.current.following) {
      const node = scrollRef.current;
      followRef.current = {
        following: false,
        lastScrollTop: node?.scrollTop ?? followRef.current.lastScrollTop,
      };
    }
  };

  const handleScroll = () => {
    const node = scrollRef.current;
    if (!node) return;
    followRef.current = computeAnsiScrollFollow(followRef.current, {
      scrollTop: node.scrollTop,
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight,
    });
  };

  return { scrollRef, handleScroll, handleWheel };
}

// Measures whether a clamped element overflows vertically across content and container resizes.
export function useElementVerticalOverflow(
  text: string | null,
  disabled: boolean,
) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);

  useLayoutEffect(() => {
    void text;
    const node = contentRef.current;
    if (!node || disabled) return;
    const measure = () =>
      setOverflowing(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [disabled, text]);

  return { contentRef, overflowing };
}
