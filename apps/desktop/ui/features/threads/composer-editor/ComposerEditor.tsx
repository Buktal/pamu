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
import { isImeComposing } from "@/lib/shortcuts";
import { stepPromptHistory } from "../submission/followupQueueStore";
import { ComposerClipboardPlugin } from "./ComposerClipboardPlugin";
import {
  buildInvalidReferenceIssueMap,
  PROGRAMMATIC_UPDATE_TAG,
} from "./referenceMarkdown";
import { SkillMentionPlugin } from "./SkillMentionPlugin";
import { shouldSubmitComposerEnter } from "./tokenTriggers";
import { WorkspaceMentionPlugin } from "./WorkspaceMentionPlugin";
import {
  $applyWorkspaceReferenceIssues,
  $createWorkspaceReferenceNode,
  type ComposerLoadedSnapshot,
  type ComposerLoadPayload,
  loadComposerPayloadIntoEditor,
  readEditorLexicalSnapshot,
  setEditorPlainTextParagraphs,
  WorkspaceReferenceNode,
} from "./WorkspaceReferenceNode";

export interface ComposerRichDraftPayload {
  editorStateJson: string;
  references: WorkspaceReference[];
}

export interface ComposerEditorChange {
  text: string;
  editorStateJson: string;
  references: WorkspaceReference[];
  hasInvalidReferences: boolean;
}

export interface ComposerEditorHandle {
  focus: () => void;
  clear: () => void;
  setText: (text: string) => void;
  loadDraft: (payload: ComposerLoadPayload) => ComposerLoadedSnapshot | null;
  insertMentionTrigger: () => void;
  insertSlashTrigger: () => void;
  insertText: (text: string) => void;
  insertWorkspaceReference: (reference: WorkspaceReference) => void;
  applyReferenceValidations: (
    validations: readonly WorkspaceReferenceValidation[],
  ) => number;
  getSnapshot: () => ComposerEditorChange;
}

export interface ComposerEditorProps {
  editorKey: string;
  workspaceId?: string | null;
  worktreePath?: string | null;
  value: string;
  richDraft?: ComposerRichDraftPayload | null;
  placeholder: string;
  ariaLabel: string;
  disabled?: boolean;
  allowEmptySubmit?: boolean;
  minRows?: 2 | 3;
  className?: string;
  extraNodes?: readonly Klass<LexicalNode>[];
  extraPlugins?: ReactNode;
  extraPopoverOpen?: boolean;
  promptHistory?: readonly string[];
  onChange: (change: ComposerEditorChange) => void;
  onSubmit: () => void;
  onPasteFiles?: (event: ClipboardEvent) => void;
}

// Replaces editor contents with plain text paragraphs synchronously without triggering user-edit loops.
export function replaceEditorWithPlainText(
  editor: LexicalEditor,
  text: string,
): void {
  setEditorPlainTextParagraphs(editor, text);
}

const ASCII_EMAIL_LOCAL_CHAR = /[A-Za-z0-9._%+-]/;

// Inserts an `@` mention trigger at the caret (adding a separating space after ASCII identifier chars) to open the `@` popover.
export function insertMentionTriggerInEditor(editor: LexicalEditor): void {
  editor.update(
    () => {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) {
        const anchorNode = selection.anchor.getNode();
        let needsLeadingSpace = false;
        if (
          selection.isCollapsed() &&
          selection.anchor.type === "text" &&
          $isTextNode(anchorNode) &&
          selection.anchor.offset > 0
        ) {
          const prevChar = anchorNode
            .getTextContent()
            .charAt(selection.anchor.offset - 1);
          needsLeadingSpace = ASCII_EMAIL_LOCAL_CHAR.test(prevChar);
        }
        selection.insertText(needsLeadingSpace ? " @" : "@");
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
          prevChar && ASCII_EMAIL_LOCAL_CHAR.test(prevChar) ? " @" : "@";
        const nextText = `${content}${prefix}`;
        lastLeaf.setTextContent(nextText);
        lastLeaf.select(nextText.length, nextText.length);
      } else {
        const node = $createTextNode("@");
        last.append(node);
        node.select(1, 1);
      }
    },
    { discrete: true },
  );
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

interface ComposerInnerBridgeProps {
  editorKey: string;
  value: string;
  richDraft?: ComposerRichDraftPayload | null;
  disabled: boolean;
  allowEmptySubmit: boolean;
  popoverOpenRef: React.RefObject<boolean>;
  promptHistory?: readonly string[];
  onChange: (change: ComposerEditorChange) => void;
  onSubmit: () => void;
  editorHandleRef: React.ForwardedRef<ComposerEditorHandle>;
}

// Internal Lexical plugin bridging imperative handles, draft hydration, IME-safe Enter submit, and change listeners.
function ComposerInnerBridge({
  editorKey,
  value,
  richDraft,
  disabled,
  allowEmptySubmit,
  popoverOpenRef,
  promptHistory,
  onChange,
  onSubmit,
  editorHandleRef,
}: ComposerInnerBridgeProps) {
  const [editor] = useLexicalComposerContext();
  const composingRef = useRef(false);
  const lastEmittedTextRef = useRef<string>(value);
  const lastHydratedKeyRef = useRef<string | null>(null);
  const historyCursorRef = useRef<number | null>(null);
  const promptHistoryRef = useRef<readonly string[]>(promptHistory ?? []);
  promptHistoryRef.current = promptHistory ?? [];
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  onChangeRef.current = onChange;
  onSubmitRef.current = onSubmit;

  // Keeps Lexical editability synchronized with the disabled prop.
  useEffect(() => {
    editor.setEditable(!disabled);
  }, [disabled, editor]);

  // Tracks Lexical composition events for CJK IME Enter protection.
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
    return () => {
      unregisterStart();
      unregisterEnd();
    };
  }, [editor]);

  // Hydrates editor state when switching threads/keys (restoring rich JSON or reconstructing reference chips).
  useEffect(() => {
    if (lastHydratedKeyRef.current === editorKey) {
      return;
    }
    lastHydratedKeyRef.current = editorKey;
    historyCursorRef.current = null;
    const { snapshot } = loadComposerPayloadIntoEditor(editor, {
      text: value,
      richDraft,
      references: richDraft?.references,
    });
    editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
    lastEmittedTextRef.current = snapshot.text;
  }, [editor, editorKey, richDraft, value]);

  // Synchronizes external draft updates (send clear, starter pills, 256 KiB truncation, or failure handoff).
  useEffect(() => {
    if (value === lastEmittedTextRef.current) {
      return;
    }
    const { snapshot } = loadComposerPayloadIntoEditor(editor, {
      text: value,
      richDraft,
      references: richDraft?.references,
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
        snapshot.text.trim().length === 0 && snapshot.references.length === 0;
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
        if (disabled) return false;
        const composing =
          composingRef.current ||
          editor.isComposing() ||
          Boolean(event && isImeComposing(event));
        const snapshot = readEditorSnapshot(editor);
        const shouldSubmit = shouldSubmitComposerEnter({
          shiftKey: event?.shiftKey,
          ctrlKey: event?.ctrlKey,
          metaKey: event?.metaKey,
          altKey: event?.altKey,
          isComposing: composing,
          popoverOpen: popoverOpenRef.current,
          hasContent:
            allowEmptySubmit ||
            snapshot.text.trim().length > 0 ||
            snapshot.references.length > 0,
        });
        if (!shouldSubmit) {
          return false;
        }
        event?.preventDefault();
        onSubmitRef.current();
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [allowEmptySubmit, disabled, editor, popoverOpenRef]);

  // Exposes imperative focus, clear, text replacement, reference insertion, and validation marking to callers.
  useImperativeHandle(
    editorHandleRef,
    () => ({
      focus: () => {
        editor.focus();
      },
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
      insertMentionTrigger: () => {
        const run = () => {
          editor.focus();
          insertMentionTriggerInEditor(editor);
        };
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(run);
        } else {
          run();
        }
      },
      insertSlashTrigger: () => {
        const run = () => {
          editor.focus();
          insertSlashTriggerInEditor(editor);
        };
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(run);
        } else {
          run();
        }
      },
      // Appends normalized plain-text paragraphs (such as quoted terminal selections) and moves caret to end.
      insertText: (text: string) => {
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
      },
      insertWorkspaceReference: (reference: WorkspaceReference) => {
        editor.update(() => {
          const refNode = $createWorkspaceReferenceNode(reference);
          const trailingSpace = $createTextNode(" ");
          const selection = $getSelection();
          if ($isRangeSelection(selection)) {
            selection.insertNodes([refNode, trailingSpace]);
            trailingSpace.selectEnd();
          } else {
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
          }
        });
      },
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
    }),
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
    value,
    richDraft,
    placeholder,
    ariaLabel,
    disabled = false,
    allowEmptySubmit = false,
    minRows = 2,
    className,
    extraNodes = [],
    extraPlugins,
    extraPopoverOpen = false,
    promptHistory,
    onChange,
    onSubmit,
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
  const innerHandleRef = useRef<ComposerEditorHandle | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useImperativeHandle(
    forwardedRef,
    () => ({
      focus: () => innerHandleRef.current?.focus(),
      clear: () => innerHandleRef.current?.clear(),
      setText: (text) => innerHandleRef.current?.setText(text),
      loadDraft: (payload) =>
        innerHandleRef.current?.loadDraft(payload) ?? null,
      insertMentionTrigger: () =>
        innerHandleRef.current?.insertMentionTrigger(),
      insertSlashTrigger: () => innerHandleRef.current?.insertSlashTrigger(),
      insertText: (text) => innerHandleRef.current?.insertText(text),
      insertWorkspaceReference: (ref) =>
        innerHandleRef.current?.insertWorkspaceReference(ref),
      applyReferenceValidations: (validations) =>
        innerHandleRef.current?.applyReferenceValidations(validations) ?? 0,
      getSnapshot: () =>
        innerHandleRef.current?.getSnapshot() ?? {
          text: value,
          editorStateJson: richDraft?.editorStateJson ?? "",
          references: richDraft?.references ?? [],
          hasInvalidReferences: false,
        },
    }),
    [richDraft, value],
  );

  // LexicalComposer reads initialConfig once on mount; editability updates live via ComposerInnerBridge.
  const [initialConfig] = useState(() => ({
    namespace: "pamu-composer",
    editable: !disabled,
    nodes: [WorkspaceReferenceNode, ...extraNodes],
    onError: (error: Error) => {
      throw error;
    },
    theme: {
      paragraph: "m-0 leading-6",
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

  // Attaches a capture-phase paste listener so attachment handlers intercept files and >= 15 KiB text before Lexical.
  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const onPaste = (event: ClipboardEvent) => {
      if (!disabled && onPasteFiles) {
        onPasteFiles(event);
      }
    };
    node.addEventListener("paste", onPaste, true);
    return () => {
      node.removeEventListener("paste", onPaste, true);
    };
  }, [disabled, onPasteFiles]);

  const minHeightClass = minRows === 3 ? "min-h-14" : "min-h-10";

  return (
    <div
      ref={containerRef}
      data-testid="composer-editor-container"
      className={cn("relative w-full transition-colors", className)}
    >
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
          disabled={disabled}
          onOpenChange={handleSkillPopoverOpenChange}
        />
        {extraPlugins}
        <div className="relative w-full">
          <PlainTextPlugin
            contentEditable={
              <ContentEditable
                aria-label={ariaLabel}
                aria-placeholder={placeholder}
                data-testid="composer-lexical-input"
                placeholder={
                  <div className="pointer-events-none absolute top-0 left-0 right-0 select-none truncate px-3.5 pt-2.5 text-base text-subtle-foreground">
                    {placeholder}
                  </div>
                }
                className={cn(
                  "max-h-40 w-full overflow-y-auto bg-transparent px-3.5 pt-2.5 pb-2 text-base text-foreground break-words focus:outline-none",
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
          popoverOpenRef={popoverOpenRef}
          onChange={onChange}
          onSubmit={onSubmit}
          editorHandleRef={innerHandleRef}
        />
      </LexicalComposer>
    </div>
  );
});
