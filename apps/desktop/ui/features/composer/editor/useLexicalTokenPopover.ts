/**
 * Shared Lexical token-popover controller hook reused by both `/` (`SlashCommandPlugin`)
 * and `@` (`WorkspaceMentionPlugin`) completion plugins.
 * Centralizes IME composition freezing, blur dismissal, Escape signature memory,
 * wrap-around ArrowUp/ArrowDown navigation, and Enter/Tab selection handling.
 */
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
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
} from "lexical";
import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { isImeComposing } from "@/lib/shortcuts";
import {
  type ActiveComposerTokenSnapshot,
  type ComposerTokenTrigger,
  getComposerTriggerSignature,
  getWrappedPopoverIndex,
  shouldFreezeTriggerWhileComposing,
} from "./tokenTriggers";

export interface UseLexicalTokenPopoverOptions {
  trigger: ComposerTokenTrigger;
  enabled: boolean;
  itemCount: number;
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
  activeTokenRef: MutableRefObject<ActiveComposerTokenSnapshot | null>;
  isOpen: boolean;
  selectedIndex: number;
  setSelectedIndex: (index: number) => void;
  clearActiveToken: () => void;
}

// Manages Lexical token detection, IME guards, Escape dismissal memory, and keyboard navigation.
export function useLexicalTokenPopover({
  trigger,
  enabled,
  itemCount,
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
  const composingRef = useRef(false);
  const readNextTokenRef = useRef(readNextToken);
  readNextTokenRef.current = readNextToken;
  const shouldSuppressUpdateRef = useRef(shouldSuppressUpdate);
  shouldSuppressUpdateRef.current = shouldSuppressUpdate;
  const onCommitIndexRef = useRef(onCommitIndex);
  onCommitIndexRef.current = onCommitIndex;

  const isOpen =
    enabled && activeToken !== null && activeToken.trigger === trigger;

  // Clears the active token and resets selection/dismissal state after commit or external reset.
  const clearActiveToken = useCallback(() => {
    activeTokenRef.current = null;
    dismissedSignatureRef.current = null;
    setActiveToken(null);
    setSelectedIndex(0);
  }, []);

  // Notifies the parent editor whenever popover visibility changes so Enter submit stays coordinated.
  useEffect(() => {
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  // Clamps selectedIndex whenever the candidate list shrinks.
  useEffect(() => {
    setSelectedIndex((current) =>
      itemCount === 0 ? 0 : Math.min(current, itemCount - 1),
    );
  }, [itemCount]);

  // Tracks IME composition start/end and closes the popover when Lexical loses focus.
  useEffect(() => {
    const unregisterStart = editor.registerCommand(
      COMPOSITION_START_COMMAND,
      () => {
        composingRef.current = true;
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    const unregisterEnd = editor.registerCommand(
      COMPOSITION_END_COMMAND,
      () => {
        composingRef.current = false;
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    const unregisterBlur = editor.registerCommand(
      BLUR_COMMAND,
      () => {
        activeTokenRef.current = null;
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
  }, [editor]);

  // Recomputes active token state on Lexical updates while honoring IME freeze and Escape dismissal.
  useEffect(() => {
    return editor.registerUpdateListener(
      ({ editorState, dirtyElements, dirtyLeaves, tags }) => {
        if (!enabled || shouldSuppressUpdateRef.current?.(tags)) {
          if (activeTokenRef.current !== null) {
            activeTokenRef.current = null;
            setActiveToken(null);
          }
          return;
        }
        const isComposing = composingRef.current || editor.isComposing();
        if (shouldFreezeTriggerWhileComposing(isComposing)) {
          return;
        }

        const selectionOnly =
          dirtyElements.size === 0 && dirtyLeaves.size === 0;
        const { nextToken, handledMutation } = readNextTokenRef.current({
          editorState,
          previousToken: activeTokenRef.current,
          selectionOnly,
          isComposing,
        });
        if (handledMutation) {
          return;
        }

        const nextSignature = getComposerTriggerSignature(nextToken);
        if (nextSignature === null) {
          dismissedSignatureRef.current = null;
          if (activeTokenRef.current !== null) {
            activeTokenRef.current = null;
            setActiveToken(null);
          }
          return;
        }

        if (dismissedSignatureRef.current === nextSignature) {
          if (activeTokenRef.current !== null) {
            activeTokenRef.current = null;
            setActiveToken(null);
          }
          return;
        }

        dismissedSignatureRef.current = null;
        const prevSignature = getComposerTriggerSignature(
          activeTokenRef.current,
        );
        activeTokenRef.current = nextToken;
        if (prevSignature !== nextSignature) {
          setActiveToken(nextToken);
          setSelectedIndex(0);
        }
      },
    );
  }, [editor, enabled]);

  // Handles ArrowUp/Down wrap navigation, Enter/Tab selection, and Escape dismissal while open.
  useEffect(() => {
    if (!isOpen) return;

    const unregisterDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        if (itemCount === 0) return false;
        event?.preventDefault();
        setSelectedIndex((current) =>
          getWrappedPopoverIndex(current, 1, itemCount),
        );
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        if (itemCount === 0) return false;
        event?.preventDefault();
        setSelectedIndex((current) =>
          getWrappedPopoverIndex(current, -1, itemCount),
        );
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        if (itemCount === 0) return false;
        event?.preventDefault();
        onCommitIndexRef.current(selectedIndex);
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterTab = editor.registerCommand(
      KEY_TAB_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        if (itemCount === 0) return false;
        event?.preventDefault();
        onCommitIndexRef.current(selectedIndex);
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterEscape = editor.registerCommand(
      KEY_ESCAPE_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        event?.preventDefault();
        dismissedSignatureRef.current = getComposerTriggerSignature(
          activeTokenRef.current,
        );
        activeTokenRef.current = null;
        setActiveToken(null);
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    return () => {
      unregisterDown();
      unregisterUp();
      unregisterEnter();
      unregisterTab();
      unregisterEscape();
    };
  }, [editor, isOpen, itemCount, selectedIndex]);

  return {
    activeToken,
    activeTokenRef,
    isOpen,
    selectedIndex,
    setSelectedIndex,
    clearActiveToken,
  };
}
