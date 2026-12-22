/**
 * Deferred Shiki syntax highlighting hook for Markdown code blocks.
 * Loads tokens asynchronously on demand and postpones DOM commits while the user holds an active text selection.
 */
import { type RefObject, useEffect, useRef, useState } from "react";
import {
  type CodeThemeMode,
  getCachedCodeTokens,
  type HighlightedCodeResult,
  highlightCodeToTokens,
} from "@/components/markdown/shikiHighlighter";

interface BoundHighlightEntry {
  code: string;
  language: string;
  themeMode: CodeThemeMode;
  result: HighlightedCodeResult;
}

// Reports whether the user currently holds a non-collapsed text selection inside container.
function isSelectionInsideNode(container: HTMLElement | null): boolean {
  if (!container || typeof window === "undefined") return false;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return false;
  }
  const anchorInside =
    selection.anchorNode !== null && container.contains(selection.anchorNode);
  const focusInside =
    selection.focusNode !== null && container.contains(selection.focusNode);
  return anchorInside || focusInside;
}

// Checks whether a cached highlight entry matches the current code, language, and theme.
function matchesHighlightTarget(
  entry: BoundHighlightEntry | null,
  code: string,
  language: string,
  themeMode: CodeThemeMode,
): entry is BoundHighlightEntry {
  return (
    entry !== null &&
    entry.code === code &&
    entry.language === language &&
    entry.themeMode === themeMode
  );
}

// Loads Shiki tokens on demand and defers committing them while the user is selecting inside preRef.
export function useSelectionSafeHighlight(
  code: string,
  language: string,
  themeMode: CodeThemeMode,
  enabled: boolean,
  preRef: RefObject<HTMLPreElement | null>,
): HighlightedCodeResult | null {
  const [highlighted, setHighlighted] = useState<BoundHighlightEntry | null>(
    () => {
      if (!enabled) return null;
      const cached = getCachedCodeTokens(code, language, themeMode);
      return cached ? { code, language, themeMode, result: cached } : null;
    },
  );
  const pendingRef = useRef<BoundHighlightEntry | null>(null);
  const targetRef = useRef({ code, language, themeMode, enabled });
  targetRef.current = { code, language, themeMode, enabled };

  useEffect(() => {
    if (!enabled) {
      pendingRef.current = null;
      setHighlighted(null);
      return;
    }

    const commitTokens = (result: HighlightedCodeResult | null) => {
      if (!result) {
        pendingRef.current = null;
        setHighlighted(null);
        return;
      }
      const entry: BoundHighlightEntry = {
        code,
        language,
        themeMode,
        result,
      };
      if (isSelectionInsideNode(preRef.current)) {
        pendingRef.current = entry;
        return;
      }
      pendingRef.current = null;
      setHighlighted(entry);
    };

    const cached = getCachedCodeTokens(code, language, themeMode);
    if (cached) {
      commitTokens(cached);
      return;
    }

    let cancelled = false;
    void highlightCodeToTokens(code, language, themeMode).then((result) => {
      if (!cancelled) commitTokens(result);
    });
    return () => {
      cancelled = true;
    };
  }, [code, enabled, language, preRef, themeMode]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const flushWhenUnselected = () => {
      const pending = pendingRef.current;
      if (!pending || isSelectionInsideNode(preRef.current)) return;
      pendingRef.current = null;
      const current = targetRef.current;
      if (
        current.enabled &&
        matchesHighlightTarget(
          pending,
          current.code,
          current.language,
          current.themeMode,
        )
      ) {
        setHighlighted(pending);
      }
    };
    document.addEventListener("selectionchange", flushWhenUnselected);
    return () => {
      document.removeEventListener("selectionchange", flushWhenUnselected);
    };
  }, [preRef]);

  if (!enabled) return null;
  if (matchesHighlightTarget(highlighted, code, language, themeMode)) {
    return highlighted.result;
  }
  return getCachedCodeTokens(code, language, themeMode);
}
