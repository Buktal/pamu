/**
 * Shared Lexical token-popover controller hook and selection helpers reused by `/`
 * (`SlashCommandPlugin`), `@` (`WorkspaceMentionPlugin`), and `$` (`SkillMentionPlugin`)
 * completion plugins.
 * Centralizes collapsed TextNode selection reading, token snapshot reconciliation,
 * IME composition freezing, blur dismissal, Escape signature memory,
 * wrap-around ArrowUp/ArrowDown navigation, and Enter/Tab selection handling.
 */
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { clamp } from "es-toolkit";
import {
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  BLUR_COMMAND,
  COMMAND_PRIORITY_CRITICAL,
  COMMAND_PRIORITY_LOW,
  COMPOSITION_END_COMMAND,
  COMPOSITION_START_COMMAND,
  type EditorState,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_ESCAPE_COMMAND,
  KEY_TAB_COMMAND,
  type TextNode,
} from "lexical";
import {
  type CSSProperties,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createImeCompositionGuard } from "@/lib/ime";
import { isImeComposing } from "@/lib/shortcuts";
import {
  type ActiveComposerTokenSnapshot,
  type ComposerTextSelectionSnapshot,
  type ComposerTokenTrigger,
  getComposerTriggerSignature,
  getWrappedPopoverIndex,
  reconcileActiveTokenSnapshot,
  shouldFreezeTriggerWhileComposing,
} from "./tokenTriggers";

export interface UseLexicalTokenPopoverOptions {
  trigger: ComposerTokenTrigger;
  enabled: boolean;
  getItemCount: () => number;
  shouldSuppressUpdate?: (tags: Set<string>) => boolean;
  readNextToken: (params: {
    editorState: EditorState;
    previousToken: ActiveComposerTokenSnapshot | null;
    selectionOnly: boolean;
    isComposing: boolean;
  }) => {
    nextToken: ActiveComposerTokenSnapshot | null;
    handledMutation?: boolean;
  };
  onCommitIndex: (index: number) => void;
  onOpenChange?: (open: boolean) => void;
}

export interface UseLexicalTokenPopoverResult {
  activeToken: ActiveComposerTokenSnapshot | null;
  activeTokenRef: RefObject<ActiveComposerTokenSnapshot | null>;
  isOpen: boolean;
  selectedIndex: number;
  setSelectedIndex: (index: number) => void;
  clearActiveToken: () => void;
}

// Reads the current collapsed Lexical TextNode selection, or null when selection is non-text or expanded.
export function $readCollapsedTextSelection(): {
  node: TextNode;
  snapshot: ComposerTextSelectionSnapshot;
} | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return null;
  }
  const { anchor } = selection;
  if (anchor.type !== "text") {
    return null;
  }
  const node = anchor.getNode();
  if (!$isTextNode(node)) {
    return null;
  }
  const text = node.getTextContent();
  return {
    node,
    snapshot: {
      cursorOffset: anchor.offset,
      nodeKey: node.getKey(),
      text,
      textBeforeCursor: text.slice(0, anchor.offset),
    },
  };
}

// Creates a Lexical token reader reconciling collapsed TextNode triggers for the given trigger set.
export function createReconciledTokenReader(
  enabledTriggers: readonly ComposerTokenTrigger[],
): UseLexicalTokenPopoverOptions["readNextToken"] {
  return ({ editorState, previousToken, selectionOnly }) => {
    let nextToken: ActiveComposerTokenSnapshot | null = null;
    editorState.read(() => {
      const current = $readCollapsedTextSelection();
      if (!current) {
        nextToken = null;
        return;
      }
      nextToken = reconcileActiveTokenSnapshot(
        previousToken,
        current.snapshot,
        selectionOnly,
        enabledTriggers,
      );
    });
    return { nextToken };
  };
}

// Clamps a candidate index to the valid bounds of the current candidate list.
export function resolveSafeSelectedIndex(
  current: number,
  count: number,
): number {
  return count <= 0 ? 0 : clamp(current, 0, count - 1);
}

// Pure keyboard handler controller reading dynamic item counts across async fetches.
export function createTokenPopoverKeyController(params: {
  getItemCount: () => number;
  getSelectedIndex: () => number;
  setSelectedIndex: (index: number) => void;
  onCommitIndex: (index: number) => void;
  onDismiss: () => void;
  isStepBlocked?: () => boolean;
  isCommitOrEscapeBlocked?: () => boolean;
}) {
  return {
    step(event: KeyboardEvent | null, delta: 1 | -1): boolean {
      if ((event && isImeComposing(event)) || params.isStepBlocked?.()) {
        return false;
      }
      const count = params.getItemCount();
      if (count <= 0) return false;
      event?.preventDefault();
      const base = resolveSafeSelectedIndex(params.getSelectedIndex(), count);
      params.setSelectedIndex(getWrappedPopoverIndex(base, delta, count));
      return true;
    },
    commit(event: KeyboardEvent | null): boolean {
      if (
        (event && isImeComposing(event)) ||
        params.isCommitOrEscapeBlocked?.()
      ) {
        return false;
      }
      const count = params.getItemCount();
      if (count <= 0) return false;
      event?.preventDefault();
      params.onCommitIndex(
        resolveSafeSelectedIndex(params.getSelectedIndex(), count),
      );
      return true;
    },
    escape(event: KeyboardEvent | null): boolean {
      if (
        (event && isImeComposing(event)) ||
        params.isCommitOrEscapeBlocked?.()
      ) {
        return false;
      }
      event?.preventDefault();
      params.onDismiss();
      return true;
    },
  };
}

interface TokenPopoverMutableRefs {
  activeTokenRef: RefObject<ActiveComposerTokenSnapshot | null>;
  dismissedSignatureRef: RefObject<string | null>;
  activeComposingRef: RefObject<boolean>;
  imeGuardRef: RefObject<ReturnType<typeof createImeCompositionGuard>>;
  getItemCountRef: RefObject<() => number>;
  selectedIndexRef: RefObject<number>;
  readNextTokenRef: RefObject<UseLexicalTokenPopoverOptions["readNextToken"]>;
  shouldSuppressUpdateRef: RefObject<
    UseLexicalTokenPopoverOptions["shouldSuppressUpdate"]
  >;
  onCommitIndexRef: RefObject<(index: number) => void>;
}

// Registers Lexical composition, blur, and update listeners to track the active completion token.
function useTokenPopoverEditorListeners(
  editor: ReturnType<typeof useLexicalComposerContext>[0],
  enabled: boolean,
  refs: TokenPopoverMutableRefs,
  setActiveToken: (token: ActiveComposerTokenSnapshot | null) => void,
  updateSelectedIndex: (index: number) => void,
) {
  useEffect(() => {
    const unregisterStart = editor.registerCommand(
      COMPOSITION_START_COMMAND,
      () => {
        refs.activeComposingRef.current = true;
        refs.imeGuardRef.current.onCompositionStart();
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    const unregisterEnd = editor.registerCommand(
      COMPOSITION_END_COMMAND,
      () => {
        refs.activeComposingRef.current = false;
        refs.imeGuardRef.current.onCompositionEnd();
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    const unregisterBlur = editor.registerCommand(
      BLUR_COMMAND,
      () => {
        refs.activeTokenRef.current = null;
        setActiveToken(null);
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    return () => {
      unregisterStart();
      unregisterEnd();
      unregisterBlur();
    };
  }, [editor, refs, setActiveToken]);

  useEffect(() => {
    return editor.registerUpdateListener(
      ({ editorState, dirtyElements, dirtyLeaves, tags }) => {
        if (!enabled || refs.shouldSuppressUpdateRef.current?.(tags)) {
          if (refs.activeTokenRef.current !== null) {
            refs.activeTokenRef.current = null;
            setActiveToken(null);
          }
          return;
        }
        const isComposing =
          refs.activeComposingRef.current || editor.isComposing();
        if (shouldFreezeTriggerWhileComposing(isComposing)) return;

        const selectionOnly =
          dirtyElements.size === 0 && dirtyLeaves.size === 0;
        const { nextToken, handledMutation } = refs.readNextTokenRef.current({
          editorState,
          previousToken: refs.activeTokenRef.current,
          selectionOnly,
          isComposing,
        });
        if (handledMutation) return;

        const nextSignature = getComposerTriggerSignature(nextToken);
        if (
          nextSignature === null ||
          refs.dismissedSignatureRef.current === nextSignature
        ) {
          if (nextSignature === null) {
            refs.dismissedSignatureRef.current = null;
          }
          if (refs.activeTokenRef.current !== null) {
            refs.activeTokenRef.current = null;
            setActiveToken(null);
          }
          return;
        }

        refs.dismissedSignatureRef.current = null;
        const prevSignature = getComposerTriggerSignature(
          refs.activeTokenRef.current,
        );
        refs.activeTokenRef.current = nextToken;
        if (prevSignature !== nextSignature) {
          setActiveToken(nextToken);
          updateSelectedIndex(0);
        }
      },
    );
  }, [editor, enabled, refs, setActiveToken, updateSelectedIndex]);
}

// Registers ArrowUp/Down, Enter/Tab, and Escape Lexical commands while the token popover is open.
function useTokenPopoverKeyCommands(
  editor: ReturnType<typeof useLexicalComposerContext>[0],
  isOpen: boolean,
  refs: TokenPopoverMutableRefs,
  setActiveToken: (token: ActiveComposerTokenSnapshot | null) => void,
  updateSelectedIndex: (index: number) => void,
) {
  useEffect(() => {
    if (!isOpen) return;

    const controller = createTokenPopoverKeyController({
      getItemCount: () => refs.getItemCountRef.current(),
      getSelectedIndex: () => refs.selectedIndexRef.current,
      setSelectedIndex: updateSelectedIndex,
      onCommitIndex: (index) => refs.onCommitIndexRef.current(index),
      isStepBlocked: () =>
        refs.activeComposingRef.current || editor.isComposing(),
      isCommitOrEscapeBlocked: () =>
        refs.imeGuardRef.current.isComposingOrRecentlyEnded() ||
        editor.isComposing(),
      onDismiss: () => {
        refs.dismissedSignatureRef.current = getComposerTriggerSignature(
          refs.activeTokenRef.current,
        );
        refs.activeTokenRef.current = null;
        setActiveToken(null);
      },
    });

    const unregisterDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      (event) => controller.step(event, 1),
      COMMAND_PRIORITY_CRITICAL,
    );
    const unregisterUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (event) => controller.step(event, -1),
      COMMAND_PRIORITY_CRITICAL,
    );
    const unregisterEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => controller.commit(event),
      COMMAND_PRIORITY_CRITICAL,
    );
    const unregisterTab = editor.registerCommand(
      KEY_TAB_COMMAND,
      (event) => controller.commit(event),
      COMMAND_PRIORITY_CRITICAL,
    );
    const unregisterEscape = editor.registerCommand(
      KEY_ESCAPE_COMMAND,
      (event) => controller.escape(event),
      COMMAND_PRIORITY_CRITICAL,
    );

    return () => {
      unregisterDown();
      unregisterUp();
      unregisterEnter();
      unregisterTab();
      unregisterEscape();
    };
  }, [editor, isOpen, refs, setActiveToken, updateSelectedIndex]);
}

// Manages Lexical token detection, IME guards, Escape dismissal memory, and keyboard navigation.
export function useLexicalTokenPopover({
  trigger,
  enabled,
  getItemCount,
  shouldSuppressUpdate,
  readNextToken,
  onCommitIndex,
  onOpenChange,
}: UseLexicalTokenPopoverOptions): UseLexicalTokenPopoverResult {
  const [editor] = useLexicalComposerContext();
  const [activeToken, setActiveToken] =
    useState<ActiveComposerTokenSnapshot | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const activeTokenRef = useRef<ActiveComposerTokenSnapshot | null>(null);
  const dismissedSignatureRef = useRef<string | null>(null);
  const activeComposingRef = useRef(false);
  const imeGuardRef = useRef(createImeCompositionGuard());
  const getItemCountRef = useRef(getItemCount);
  getItemCountRef.current = getItemCount;
  const clampedSelectedIndex = resolveSafeSelectedIndex(
    selectedIndex,
    getItemCount(),
  );
  const selectedIndexRef = useRef(clampedSelectedIndex);
  selectedIndexRef.current = clampedSelectedIndex;
  const readNextTokenRef = useRef(readNextToken);
  readNextTokenRef.current = readNextToken;
  const shouldSuppressUpdateRef = useRef(shouldSuppressUpdate);
  shouldSuppressUpdateRef.current = shouldSuppressUpdate;
  const onCommitIndexRef = useRef(onCommitIndex);
  onCommitIndexRef.current = onCommitIndex;

  const refs = useRef<TokenPopoverMutableRefs>({
    activeTokenRef,
    dismissedSignatureRef,
    activeComposingRef,
    imeGuardRef,
    getItemCountRef,
    selectedIndexRef,
    readNextTokenRef,
    shouldSuppressUpdateRef,
    onCommitIndexRef,
  }).current;

  const isOpen =
    enabled && activeToken !== null && activeToken.trigger === trigger;

  const updateSelectedIndex = useCallback((nextIndex: number) => {
    selectedIndexRef.current = nextIndex;
    setSelectedIndex(nextIndex);
  }, []);

  const clearActiveToken = useCallback(() => {
    activeTokenRef.current = null;
    dismissedSignatureRef.current = null;
    setActiveToken(null);
    updateSelectedIndex(0);
  }, [updateSelectedIndex]);

  useEffect(() => {
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  useTokenPopoverEditorListeners(
    editor,
    enabled,
    refs,
    setActiveToken,
    updateSelectedIndex,
  );
  useTokenPopoverKeyCommands(
    editor,
    isOpen,
    refs,
    setActiveToken,
    updateSelectedIndex,
  );

  return {
    activeToken,
    activeTokenRef,
    isOpen,
    selectedIndex: clampedSelectedIndex,
    setSelectedIndex: updateSelectedIndex,
    clearActiveToken,
  };
}

const SCROLL_MASK_FADE_PX = 24;
const SCROLL_MASK_EDGE_EPSILON_PX = 1;

// Builds a vertical CSS gradient mask fading overflowed top/bottom edges of a scrollable popover list.
function buildScrollMaskStyle(
  showTop: boolean,
  showBottom: boolean,
): CSSProperties | undefined {
  if (!showTop && !showBottom) return undefined;
  const topStop = showTop
    ? `transparent 0px, black ${SCROLL_MASK_FADE_PX}px`
    : `black 0px, black ${SCROLL_MASK_FADE_PX}px`;
  const bottomStop = showBottom
    ? `black calc(100% - ${SCROLL_MASK_FADE_PX}px), transparent 100%`
    : `black calc(100% - ${SCROLL_MASK_FADE_PX}px), black 100%`;
  const maskImage = `linear-gradient(to bottom, ${topStop}, ${bottomStop})`;
  return {
    WebkitMaskImage: maskImage,
    maskImage,
    WebkitMaskRepeat: "no-repeat",
    maskRepeat: "no-repeat",
    WebkitMaskSize: "100% 100%",
    maskSize: "100% 100%",
  };
}

// Tracks top/bottom overflow state for hidden-scrollbar token popovers using scroll + ResizeObserver.
export function usePopoverScrollMask(
  scrollRef: RefObject<HTMLDivElement | null>,
  active: boolean,
  itemCount: number,
): { maskStyle: CSSProperties | undefined; onScroll: () => void } {
  const [edges, setEdges] = useState({ showTop: false, showBottom: false });

  const sync = useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      setEdges((prev) =>
        prev.showTop || prev.showBottom
          ? { showTop: false, showBottom: false }
          : prev,
      );
      return;
    }
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    const next =
      maxScroll <= SCROLL_MASK_EDGE_EPSILON_PX
        ? { showTop: false, showBottom: false }
        : {
            showTop: el.scrollTop > SCROLL_MASK_EDGE_EPSILON_PX,
            showBottom: el.scrollTop < maxScroll - SCROLL_MASK_EDGE_EPSILON_PX,
          };
    setEdges((prev) =>
      prev.showTop === next.showTop && prev.showBottom === next.showBottom
        ? prev
        : next,
    );
  }, [scrollRef]);

  useEffect(() => {
    if (!active || itemCount === 0) {
      setEdges({ showTop: false, showBottom: false });
      return;
    }
    sync();
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, [active, itemCount, scrollRef, sync]);

  return {
    maskStyle: buildScrollMaskStyle(edges.showTop, edges.showBottom),
    onScroll: sync,
  };
}
