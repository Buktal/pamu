/**
 * Shared Lexical token-popover controller hook reused by both `/` (`SlashCommandPlugin`)
 * and `@` (`WorkspaceMentionPlugin`) completion plugins.
 * Centralizes IME composition freezing, blur dismissal, Escape signature memory,
 * wrap-around ArrowUp/ArrowDown navigation, and Enter/Tab selection handling.
 */
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { clamp } from "es-toolkit";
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
  activeTokenRef: MutableRefObject<ActiveComposerTokenSnapshot | null>;
  isOpen: boolean;
  selectedIndex: number;
  setSelectedIndex: (index: number) => void;
  clearActiveToken: () => void;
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
}) {
  return {
    step(event: KeyboardEvent | null, delta: 1 | -1): boolean {
      if (event && isImeComposing(event)) return false;
      const count = params.getItemCount();
      if (count <= 0) return false;
      event?.preventDefault();
      const base = resolveSafeSelectedIndex(params.getSelectedIndex(), count);
      params.setSelectedIndex(getWrappedPopoverIndex(base, delta, count));
      return true;
    },
    commit(event: KeyboardEvent | null): boolean {
      if (event && isImeComposing(event)) return false;
      const count = params.getItemCount();
      if (count <= 0) return false;
      event?.preventDefault();
      params.onCommitIndex(
        resolveSafeSelectedIndex(params.getSelectedIndex(), count),
      );
      return true;
    },
    escape(event: KeyboardEvent | null): boolean {
      if (event && isImeComposing(event)) return false;
      event?.preventDefault();
      params.onDismiss();
      return true;
    },
  };
}

interface TokenPopoverMutableRefs {
  activeTokenRef: MutableRefObject<ActiveComposerTokenSnapshot | null>;
  dismissedSignatureRef: MutableRefObject<string | null>;
  composingRef: MutableRefObject<boolean>;
  getItemCountRef: MutableRefObject<() => number>;
  selectedIndexRef: MutableRefObject<number>;
  readNextTokenRef: MutableRefObject<
    UseLexicalTokenPopoverOptions["readNextToken"]
  >;
  shouldSuppressUpdateRef: MutableRefObject<
    UseLexicalTokenPopoverOptions["shouldSuppressUpdate"]
  >;
  onCommitIndexRef: MutableRefObject<(index: number) => void>;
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
        refs.composingRef.current = true;
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    const unregisterEnd = editor.registerCommand(
      COMPOSITION_END_COMMAND,
      () => {
        refs.composingRef.current = false;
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
        const isComposing = refs.composingRef.current || editor.isComposing();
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
  const composingRef = useRef(false);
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
    composingRef,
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
