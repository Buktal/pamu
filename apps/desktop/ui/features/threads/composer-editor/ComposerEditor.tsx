/**
 * Shared Lexical rich-token composer editor used by both HomeView and ThreadComposerArea.
 * Supports atomic inline `WorkspaceReferenceNode` tokens, `@` virtualized popover, CJK IME safety,
 * auto-grow scroll, bounded in-memory draft hydration, and extension hooks for slash command nodes/plugins.
 */

import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import type {
  SkillReference,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
  CLEAR_HISTORY_COMMAND,
  COMMAND_PRIORITY_HIGH,
  COMMAND_PRIORITY_LOW,
  COMPOSITION_END_COMMAND,
  COMPOSITION_START_COMMAND,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_ENTER_COMMAND,
  type Klass,
  type LexicalEditor,
  type LexicalNode,
} from "lexical";
import {
  forwardRef,
  type ReactNode,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  ComboboxAriaBridgeContext,
  useComboboxAriaBridgeState,
} from "@/components/searchable-combobox";
import { stepPromptHistory } from "@/features/threads/submission/turnHistory";
import { createImeCompositionGuard, isSubmitEnterBlocked } from "@/lib/ime";
import { isImeComposing, isModEnterSubmit } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";
import { ComposerClipboardPlugin } from "./ComposerClipboardPlugin";
import {
  buildInvalidReferenceIssueMap,
  PROGRAMMATIC_UPDATE_TAG,
} from "./referenceMarkdown";
import {
  insertSkillMentionInEditor,
  SkillMentionNode,
} from "./SkillMentionNode";
import { SkillMentionPlugin } from "./SkillMentionPlugin";
import { shouldSubmitComposerEnter } from "./tokenTriggers";
import { WorkspaceMentionPlugin } from "./WorkspaceMentionPlugin";
import {
  $applyWorkspaceReferenceIssues,
  $createWorkspaceReferenceNode,
  type ComposerEditorChange,
  type ComposerEditorHandle,
  type ComposerLoadPayload,
  type ComposerRichDraftPayload,
  loadComposerPayloadIntoEditor,
  readEditorLexicalSnapshot,
  setEditorPlainTextParagraphs,
  WorkspaceReferenceNode,
} from "./WorkspaceReferenceNode";

export type {
  ComposerEditorChange,
  ComposerEditorHandle,
  ComposerRichDraftPayload,
};

export interface ComposerEditorProps {
  editorKey: string;
  workspaceId?: string | null;
  worktreePath?: string | null;
  providerInstanceId?: string | null;
  activeProvider?: string | null;
  value: string;
  richDraft?: ComposerRichDraftPayload | null;
  placeholder: string;
  ariaLabel: string;
  disabled?: boolean;
  allowEmptySubmit?: boolean;
  submitOnEnter?: boolean;
  minRows?: 2 | 3;
  className?: string;
  extraNodes?: readonly Klass<LexicalNode>[];
  extraPlugins?: ReactNode;
  extraPopoverOpen?: boolean;
  promptHistory?: readonly string[];
  onChange: (change: ComposerEditorChange) => void;
  onSubmit: () => void;
  onModEnterSubmit?: () => void;
  onPasteFiles?: (event: ClipboardEvent, bypassOversizedText?: boolean) => void;
}

// Replaces editor contents with plain text paragraphs synchronously without triggering user-edit loops.
export function replaceEditorWithPlainText(
  editor: LexicalEditor,
  text: string,
): void {
  setEditorPlainTextParagraphs(editor, text);
}

const ASCII_TRIGGER_PREFIX_CHAR = /[A-Za-z0-9._%+-]/;

// Inserts a trigger character (`@` or `$`) at the caret (adding a separating space after ASCII identifier chars).
function insertTriggerCharInEditor(
  editor: LexicalEditor,
  trigger: "@" | "$",
): void {
  editor.update(
    () => {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) {
        const anchorNode = selection.anchor.getNode();
        const needsLeadingSpace =
          selection.isCollapsed() &&
          selection.anchor.type === "text" &&
          $isTextNode(anchorNode) &&
          selection.anchor.offset > 0 &&
          ASCII_TRIGGER_PREFIX_CHAR.test(
            anchorNode.getTextContent().charAt(selection.anchor.offset - 1),
          );
        selection.insertText(needsLeadingSpace ? ` ${trigger}` : trigger);
        return;
      }
      const root = $getRoot();
      const existingLast = root.getLastChild();
      const last = $isElementNode(existingLast)
        ? existingLast
        : (() => {
            const paragraph = $createParagraphNode();
            root.append(paragraph);
            return paragraph;
          })();
      const lastLeaf = last.getLastChild();
      if ($isTextNode(lastLeaf)) {
        const content = lastLeaf.getTextContent();
        const prevChar = content.length > 0 ? content[content.length - 1] : "";
        const prefix =
          prevChar && ASCII_TRIGGER_PREFIX_CHAR.test(prevChar)
            ? ` ${trigger}`
            : trigger;
        const nextText = `${content}${prefix}`;
        lastLeaf.setTextContent(nextText);
        lastLeaf.select(nextText.length, nextText.length);
      } else {
        const node = $createTextNode(trigger);
        last.append(node);
        node.select(1, 1);
      }
    },
    { discrete: true },
  );
}

// Inserts an `@` mention trigger at the caret (adding a separating space after ASCII identifier chars) to open the `@` popover.
export function insertMentionTriggerInEditor(editor: LexicalEditor): void {
  insertTriggerCharInEditor(editor, "@");
}

// Inserts a `$` skill trigger at the caret (adding a separating space after ASCII identifier chars) to open the `$` popover.
export function insertSkillTriggerInEditor(editor: LexicalEditor): void {
  insertTriggerCharInEditor(editor, "$");
}

// Inserts a `/` slash trigger strictly at prompt start (without duplicating an existing leading `/`) to open the `/` popover.
export function insertSlashTriggerInEditor(editor: LexicalEditor): void {
  editor.update(
    () => {
      const root = $getRoot();
      const existingFirst = root.getFirstChild();
      const firstBlock = $isElementNode(existingFirst)
        ? existingFirst
        : (() => {
            const paragraph = $createParagraphNode();
            root.append(paragraph);
            return paragraph;
          })();
      const firstChild = firstBlock.getFirstChild();
      if ($isTextNode(firstChild)) {
        const content = firstChild.getTextContent();
        if (content.startsWith("/")) {
          firstChild.select(1, 1);
          return;
        }
        const nextText = content.length > 0 ? `/ ${content}` : "/";
        firstChild.setTextContent(nextText);
        firstChild.select(1, 1);
      } else {
        const slashNode = $createTextNode(firstChild ? "/ " : "/");
        if (firstChild) {
          firstChild.insertBefore(slashNode);
        } else {
          firstBlock.append(slashNode);
        }
        slashNode.select(1, 1);
      }
    },
    { discrete: true },
  );
}

// Reads the current prompt Markdown, serialized JSON, structured references, and invalid-token flag.
export function readEditorSnapshot(
  editor: LexicalEditor,
): ComposerEditorChange {
  return readEditorLexicalSnapshot(editor);
}

// Schedules a focus-and-insert Lexical editor mutation on the next animation frame when available.
function scheduleFocusedEditorAction(
  editor: LexicalEditor,
  action: (editor: LexicalEditor) => void,
): void {
  const run = () => {
    editor.focus();
    action(editor);
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(run);
  } else {
    run();
  }
}

// Appends normalized plain-text paragraphs (such as quoted terminal selections) and moves caret to end.
function insertNormalizedTextInEditor(
  editor: LexicalEditor,
  text: string,
): void {
  if (!text) return;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  editor.update(() => {
    const root = $getRoot();
    const hasExistingText = root.getTextContent().trim().length > 0;
    const paragraphs = lines.map((line) => {
      const p = $createParagraphNode();
      if (line.length > 0) {
        p.append($createTextNode(line));
      }
      return p;
    });
    if (!hasExistingText) {
      root.clear();
    }
    for (const p of paragraphs) {
      root.append(p);
    }
    const trailing = $createParagraphNode();
    root.append(trailing);
    trailing.selectEnd();
  });
  editor.focus();
}

// Inserts an inline workspace reference chip followed by a trailing space at selection or document end.
function insertWorkspaceReferenceInEditor(
  editor: LexicalEditor,
  reference: WorkspaceReference,
): void {
  editor.update(() => {
    const refNode = $createWorkspaceReferenceNode(reference);
    const trailingSpace = $createTextNode(" ");
    const selection = $getSelection();
    if ($isRangeSelection(selection)) {
      selection.insertNodes([refNode, trailingSpace]);
      trailingSpace.selectEnd();
      return;
    }
    const root = $getRoot();
    const last = root.getLastChild();
    if (last && "append" in last && typeof last.append === "function") {
      last.append(refNode, trailingSpace);
    } else {
      const paragraph = $createParagraphNode();
      paragraph.append(refNode, trailingSpace);
      root.append(paragraph);
    }
    trailingSpace.selectEnd();
  });
}

// Builds the imperative handle exposed by `ComposerInnerBridge` to parent views and drop routers.
function buildComposerEditorHandle(
  editor: LexicalEditor,
  lastEmittedTextRef: React.RefObject<string>,
  onChangeRef: React.RefObject<(change: ComposerEditorChange) => void>,
): ComposerEditorHandle {
  return {
    focus: () => editor.focus(),
    clear: () => {
      replaceEditorWithPlainText(editor, "");
      editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
      lastEmittedTextRef.current = "";
    },
    setText: (nextText: string) => {
      replaceEditorWithPlainText(editor, nextText);
      lastEmittedTextRef.current = nextText;
      onChangeRef.current(readEditorSnapshot(editor));
    },
    loadDraft: (payload: ComposerLoadPayload) => {
      const { snapshot } = loadComposerPayloadIntoEditor(editor, payload);
      lastEmittedTextRef.current = snapshot.text;
      return snapshot;
    },
    insertMentionTrigger: () =>
      scheduleFocusedEditorAction(editor, insertMentionTriggerInEditor),
    insertSkillTrigger: () =>
      scheduleFocusedEditorAction(editor, insertSkillTriggerInEditor),
    insertSkillMention: (skill: SkillReference) =>
      scheduleFocusedEditorAction(editor, (ed) =>
        insertSkillMentionInEditor(ed, skill),
      ),
    insertSlashTrigger: () =>
      scheduleFocusedEditorAction(editor, insertSlashTriggerInEditor),
    insertText: (text: string) => insertNormalizedTextInEditor(editor, text),
    insertWorkspaceReference: (reference: WorkspaceReference) =>
      insertWorkspaceReferenceInEditor(editor, reference),
    applyReferenceValidations: (
      validations: readonly WorkspaceReferenceValidation[],
    ) => {
      const issues = buildInvalidReferenceIssueMap(validations);
      let invalidCount = 0;
      editor.update(
        () => {
          invalidCount = $applyWorkspaceReferenceIssues(issues);
        },
        { discrete: true, tag: PROGRAMMATIC_UPDATE_TAG },
      );
      const snapshot = readEditorSnapshot(editor);
      lastEmittedTextRef.current = snapshot.text;
      onChangeRef.current(snapshot);
      return invalidCount;
    },
    getSnapshot: () => readEditorSnapshot(editor),
  };
}

interface ComposerInnerBridgeProps {
  editorKey: string;
  value: string;
  richDraft?: ComposerRichDraftPayload | null;
  disabled: boolean;
  allowEmptySubmit: boolean;
  submitOnEnter: boolean;
  popoverOpenRef: React.RefObject<boolean>;
  promptHistory?: readonly string[];
  onChange: (change: ComposerEditorChange) => void;
  onSubmit: () => void;
  onModEnterSubmit?: () => void;
  editorHandleRef: React.ForwardedRef<ComposerEditorHandle>;
}

// Internal Lexical plugin bridging imperative handles, draft hydration, IME-safe Enter submit, and change listeners.
function ComposerInnerBridge({
  editorKey,
  value,
  richDraft,
  disabled,
  allowEmptySubmit,
  submitOnEnter,
  popoverOpenRef,
  promptHistory,
  onChange,
  onSubmit,
  onModEnterSubmit,
  editorHandleRef,
}: ComposerInnerBridgeProps) {
  const [editor] = useLexicalComposerContext();
  const composingRef = useRef(false);
  const imeGuardRef = useRef(createImeCompositionGuard());
  const lastEmittedTextRef = useRef<string>(value);
  const lastHydratedKeyRef = useRef<string | null>(null);
  const historyCursorRef = useRef<number | null>(null);
  const promptHistoryRef = useRef<readonly string[]>(promptHistory ?? []);
  promptHistoryRef.current = promptHistory ?? [];
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  const onModEnterSubmitRef = useRef(onModEnterSubmit);
  onChangeRef.current = onChange;
  onSubmitRef.current = onSubmit;
  onModEnterSubmitRef.current = onModEnterSubmit;

  useEffect(() => {
    editor.setEditable(!disabled);
  }, [disabled, editor]);

  // Tracks Lexical composition events for CJK IME Enter protection with post-composition grace window.
  useEffect(() => {
    const unregisterStart = editor.registerCommand(
      COMPOSITION_START_COMMAND,
      () => {
        composingRef.current = true;
        imeGuardRef.current.onCompositionStart();
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    const unregisterEnd = editor.registerCommand(
      COMPOSITION_END_COMMAND,
      () => {
        composingRef.current = false;
        imeGuardRef.current.onCompositionEnd();
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    return () => {
      unregisterStart();
      unregisterEnd();
    };
  }, [editor]);

  // Hydrates editor state when switching threads/keys (restoring rich JSON or reconstructing reference chips).
  useEffect(() => {
    if (lastHydratedKeyRef.current === editorKey) return;
    lastHydratedKeyRef.current = editorKey;
    historyCursorRef.current = null;
    const { snapshot } = loadComposerPayloadIntoEditor(editor, {
      text: value,
      richDraft,
      references: richDraft?.references,
      skills: richDraft?.skills,
    });
    editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
    lastEmittedTextRef.current = snapshot.text;
  }, [editor, editorKey, richDraft, value]);

  // Synchronizes external draft updates (send clear, starter pills, 256 KiB truncation, or failure handoff).
  useEffect(() => {
    if (value === lastEmittedTextRef.current) return;
    const { snapshot } = loadComposerPayloadIntoEditor(editor, {
      text: value,
      richDraft,
      references: richDraft?.references,
      skills: richDraft?.skills,
    });
    lastEmittedTextRef.current = snapshot.text;
  }, [editor, richDraft, value]);

  // Emits structured text + rich JSON + workspace references on every user-driven update.
  useEffect(() => {
    return editor.registerUpdateListener(
      ({ dirtyElements, dirtyLeaves, tags }) => {
        if (tags.has(PROGRAMMATIC_UPDATE_TAG)) return;
        if (dirtyElements.size === 0 && dirtyLeaves.size === 0) return;
        historyCursorRef.current = null;
        const snapshot = readEditorSnapshot(editor);
        lastEmittedTextRef.current = snapshot.text;
        onChangeRef.current(snapshot);
      },
    );
  }, [editor]);

  // Handles empty-composer ArrowUp/ArrowDown prompt history recall when no popover or IME is active.
  useEffect(() => {
    const handleArrow = (
      event: KeyboardEvent | null,
      direction: "up" | "down",
    ) => {
      if (
        disabled ||
        composingRef.current ||
        editor.isComposing() ||
        popoverOpenRef.current ||
        (event &&
          (isImeComposing(event) ||
            event.shiftKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.altKey))
      ) {
        return false;
      }
      const history = promptHistoryRef.current;
      if (history.length === 0) return false;
      const snapshot = readEditorSnapshot(editor);
      const isEmpty =
        snapshot.text.trim().length === 0 &&
        snapshot.references.length === 0 &&
        snapshot.skills.length === 0;
      const inHistoryMode = historyCursorRef.current !== null;
      if (direction === "up" && !isEmpty && !inHistoryMode) return false;
      if (direction === "down" && !inHistoryMode) return false;

      const stepped = stepPromptHistory(
        history,
        historyCursorRef.current,
        direction,
      );
      historyCursorRef.current = stepped.cursor;
      event?.preventDefault();
      replaceEditorWithPlainText(editor, stepped.text);
      lastEmittedTextRef.current = stepped.text;
      onChangeRef.current(readEditorSnapshot(editor));
      return true;
    };

    const unregisterUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (event) => handleArrow(event, "up"),
      COMMAND_PRIORITY_LOW,
    );
    const unregisterDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      (event) => handleArrow(event, "down"),
      COMMAND_PRIORITY_LOW,
    );
    return () => {
      unregisterUp();
      unregisterDown();
    };
  }, [disabled, editor, popoverOpenRef]);

  // Submits on plain Enter while yielding to Shift+Enter, modifiers, open popovers, and CJK IME composition.
  useEffect(() => {
    return editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => {
        if (disabled || !submitOnEnter) return false;
        const composing =
          composingRef.current ||
          editor.isComposing() ||
          imeGuardRef.current.isComposingOrRecentlyEnded() ||
          Boolean(event && isSubmitEnterBlocked(event, imeGuardRef.current));
        const snapshot = readEditorSnapshot(editor);
        const hasContent =
          allowEmptySubmit ||
          snapshot.text.trim().length > 0 ||
          snapshot.references.length > 0 ||
          snapshot.skills.length > 0;
        const platform = useSettingsStore.getState().hostInfo.platform;
        const isModEnter = Boolean(
          event && isModEnterSubmit(event, platform) && !event.shiftKey,
        );
        if (
          isModEnter &&
          !composing &&
          !popoverOpenRef.current &&
          hasContent &&
          onModEnterSubmitRef.current
        ) {
          event?.preventDefault();
          onModEnterSubmitRef.current();
          return true;
        }
        const shouldSubmit = shouldSubmitComposerEnter({
          shiftKey: event?.shiftKey,
          ctrlKey: event?.ctrlKey,
          metaKey: event?.metaKey,
          altKey: event?.altKey,
          isComposing: composing,
          popoverOpen: popoverOpenRef.current,
          hasContent,
        });
        if (!shouldSubmit) return false;
        event?.preventDefault();
        onSubmitRef.current();
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [allowEmptySubmit, disabled, editor, popoverOpenRef, submitOnEnter]);

  useImperativeHandle(
    editorHandleRef,
    () => buildComposerEditorHandle(editor, lastEmittedTextRef, onChangeRef),
    [editor],
  );

  return null;
}

// Shared Lexical rich-token composer editor supporting atomic `@` workspace references, IME safety, and slash extensions.
export const ComposerEditor = forwardRef<
  ComposerEditorHandle,
  ComposerEditorProps
>(function ComposerEditor(
  {
    editorKey,
    workspaceId = null,
    worktreePath = null,
    providerInstanceId = null,
    activeProvider = null,
    value,
    richDraft,
    placeholder,
    ariaLabel,
    disabled = false,
    allowEmptySubmit = false,
    submitOnEnter = true,
    minRows = 2,
    className,
    extraNodes = [],
    extraPlugins,
    extraPopoverOpen = false,
    promptHistory,
    onChange,
    onSubmit,
    onModEnterSubmit,
    onPasteFiles,
  },
  forwardedRef,
) {
  const mentionPopoverOpenRef = useRef(false);
  const skillPopoverOpenRef = useRef(false);
  const extraPopoverOpenRef = useRef(extraPopoverOpen);
  const popoverOpenRef = useRef(extraPopoverOpen);
  extraPopoverOpenRef.current = extraPopoverOpen;
  popoverOpenRef.current =
    mentionPopoverOpenRef.current ||
    skillPopoverOpenRef.current ||
    extraPopoverOpen;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const plainPasteBypassRef = useRef(false);
  const plainPasteResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  // LexicalComposer reads initialConfig once on mount; editability updates live via ComposerInnerBridge.
  const [initialConfig] = useState(() => ({
    namespace: "pamu-composer",
    editable: !disabled,
    nodes: [WorkspaceReferenceNode, SkillMentionNode, ...extraNodes],
    onError: (error: Error) => {
      throw error;
    },
    theme: {
      paragraph: "m-0 leading-[1.6]",
    },
  }));

  const handlePopoverOpenChange = useCallback((open: boolean) => {
    mentionPopoverOpenRef.current = open;
    popoverOpenRef.current =
      open || skillPopoverOpenRef.current || extraPopoverOpenRef.current;
  }, []);

  const handleSkillPopoverOpenChange = useCallback((open: boolean) => {
    skillPopoverOpenRef.current = open;
    popoverOpenRef.current =
      mentionPopoverOpenRef.current || open || extraPopoverOpenRef.current;
  }, []);

  // Attaches capture-phase listeners for Shift+Mod+V plain-text bypass and >= 32 KiB text/file paste interception.
  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const clearPlainPasteBypass = () => {
      plainPasteBypassRef.current = false;
      if (plainPasteResetTimerRef.current !== null) {
        clearTimeout(plainPasteResetTimerRef.current);
        plainPasteResetTimerRef.current = null;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "v"
      ) {
        clearPlainPasteBypass();
        plainPasteBypassRef.current = true;
        plainPasteResetTimerRef.current = setTimeout(
          clearPlainPasteBypass,
          150,
        );
      }
    };
    const onPaste = (event: ClipboardEvent) => {
      const bypass = plainPasteBypassRef.current;
      clearPlainPasteBypass();
      if (!disabled && onPasteFiles) {
        onPasteFiles(event, bypass);
      }
    };
    node.addEventListener("keydown", onKeyDown, true);
    node.addEventListener("paste", onPaste, true);
    return () => {
      clearPlainPasteBypass();
      node.removeEventListener("keydown", onKeyDown, true);
      node.removeEventListener("paste", onPaste, true);
    };
  }, [disabled, onPasteFiles]);

  const minHeightClass = minRows === 3 ? "min-h-14" : "min-h-10";
  const comboboxAriaBridge = useComboboxAriaBridgeState();
  const activeComboboxAria = comboboxAriaBridge.activeEntry;

  return (
    <div
      ref={containerRef}
      data-testid="composer-editor-container"
      className={cn("relative w-full transition-colors", className)}
    >
      <ComboboxAriaBridgeContext.Provider value={comboboxAriaBridge}>
        <LexicalComposer initialConfig={initialConfig}>
          <WorkspaceMentionPlugin
            workspaceId={workspaceId}
            worktreePath={worktreePath}
            disabled={disabled}
            onOpenChange={handlePopoverOpenChange}
          />
          <SkillMentionPlugin
            workspaceId={workspaceId}
            worktreePath={worktreePath}
            providerInstanceId={providerInstanceId}
            activeProvider={activeProvider}
            disabled={disabled}
            onOpenChange={handleSkillPopoverOpenChange}
          />
          {extraPlugins}
          <div className="relative w-full">
            <PlainTextPlugin
              contentEditable={
                <ContentEditable
                  aria-label={ariaLabel}
                  aria-multiline="true"
                  aria-placeholder={placeholder}
                  aria-expanded={activeComboboxAria ? true : undefined}
                  aria-autocomplete={activeComboboxAria ? "list" : undefined}
                  aria-controls={activeComboboxAria?.controlsId}
                  aria-activedescendant={activeComboboxAria?.activeDescendantId}
                  data-testid="composer-lexical-input"
                  placeholder={
                    <div className="pointer-events-none absolute top-0 right-0 left-0 select-none text-base text-placeholder-foreground">
                      {placeholder}
                    </div>
                  }
                  className={cn(
                    "max-h-40 w-full overflow-y-auto bg-transparent text-base text-foreground break-words focus:outline-none",
                    minHeightClass,
                    disabled && "cursor-not-allowed opacity-60",
                  )}
                />
              }
              ErrorBoundary={LexicalErrorBoundary}
            />
          </div>
          <HistoryPlugin />
          <ComposerClipboardPlugin />
          <ComposerInnerBridge
            editorKey={editorKey}
            value={value}
            richDraft={richDraft}
            promptHistory={promptHistory}
            disabled={disabled}
            allowEmptySubmit={allowEmptySubmit}
            submitOnEnter={submitOnEnter}
            popoverOpenRef={popoverOpenRef}
            onChange={onChange}
            onSubmit={onSubmit}
            onModEnterSubmit={onModEnterSubmit}
            editorHandleRef={forwardedRef}
          />
        </LexicalComposer>
      </ComboboxAriaBridgeContext.Provider>
    </div>
  );
});
