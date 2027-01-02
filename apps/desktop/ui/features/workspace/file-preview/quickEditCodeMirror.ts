/**
 * CodeMirror 6 theme and extension factory for the workspace file quick editor.
 * Binds typography, colors, gutters, and active-line highlights strictly to App.css tokens.
 */
import {
  defaultKeymap,
  history,
  historyKeymap,
  simplifySelection,
} from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import {
  Annotation,
  Compartment,
  EditorState,
  type Text,
  Transaction,
} from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { type RefObject, useEffect, useRef } from "react";
import { createImeCompositionGuard } from "@/lib/ime";

/** Marks programmatic prop-sync transactions so `updateListener` skips echoing drafts back. */
export const externalSyncAnnotation = Annotation.define<boolean>();

export interface QuickEditorCompartments {
  wrap: Compartment;
  readOnly: Compartment;
  ariaLabel: Compartment;
}

export type QuickEditorLineSeparator = "\r\n" | "\r" | "\n";

// Detects the dominant line-ending sequence so CodeMirror preserves CRLF/CR/LF on round-trip saves.
export function detectLineSeparator(content: string): QuickEditorLineSeparator {
  let crlfCount = 0;
  let crCount = 0;
  let lfCount = 0;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === "\r") {
      if (content[i + 1] === "\n") {
        crlfCount += 1;
        i += 1;
      } else {
        crCount += 1;
      }
    } else if (ch === "\n") {
      lfCount += 1;
    }
  }
  if (crlfCount > lfCount && crlfCount > crCount) return "\r\n";
  if (crCount > lfCount && crCount > crlfCount) return "\r";
  return "\n";
}

// Serializes a CodeMirror document using the file's original line-ending convention.
export function serializeQuickEditorDoc(
  doc: Text,
  lineSeparator: QuickEditorLineSeparator,
): string {
  return doc.sliceString(0, undefined, lineSeparator);
}

export interface QuickEditorCallbacks {
  getSaving: () => boolean;
  getLineSeparator: () => QuickEditorLineSeparator;
  isImeComposingOrRecentlyEnded?: () => boolean;
  onChangeDraft: (content: string) => void;
  onSave: () => void;
  onRequestCancel: () => void;
}

// Allocates fresh reactive CodeMirror compartments for one mounted quick editor instance.
export function createQuickEditorCompartments(): QuickEditorCompartments {
  return {
    wrap: new Compartment(),
    readOnly: new Compartment(),
    ariaLabel: new Compartment(),
  };
}

// Builds the semantic-token CodeMirror theme synced with dual-track `--code-font-size` scaling.
export function buildQuickEditorTheme() {
  return EditorView.theme({
    "&": {
      height: "100%",
      backgroundColor: "var(--background)",
      color: "var(--foreground)",
      fontFamily: "var(--code-font-family)",
      fontSize: "var(--code-font-size)",
      lineHeight: "var(--code-line-height)",
    },
    "&.cm-focused": {
      outline: "2px solid var(--ring)",
      outlineOffset: "-2px",
    },
    ".cm-scroller": {
      fontFamily: "var(--code-font-family)",
      lineHeight: "var(--code-line-height)",
      overflow: "auto",
    },
    ".cm-content": {
      padding: "12px 16px",
      caretColor: "var(--foreground)",
      minHeight: "100%",
    },
    ".cm-gutters": {
      backgroundColor: "var(--surface)",
      color: "var(--subtle-foreground)",
      borderRight: "1px solid var(--border-subtle)",
      fontVariantNumeric: "tabular-nums",
    },
    ".cm-lineNumbers .cm-gutterElement": {
      padding: "0 12px",
      minWidth: "2.75rem",
    },
    ".cm-activeLine": {
      backgroundColor: "var(--hover)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "var(--surface-hover)",
      color: "var(--foreground)",
    },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
      backgroundColor: "var(--selected)",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--foreground)",
    },
  });
}

// Creates the initial CodeMirror `EditorState` with IME-safe Save/Cancel bindings and history.
export function createQuickEditorState(params: {
  initialDoc: string;
  wrapLines: boolean;
  saving: boolean;
  ariaLabel: string;
  compartments: QuickEditorCompartments;
  callbacks: QuickEditorCallbacks;
}): EditorState {
  const { initialDoc, wrapLines, saving, ariaLabel, compartments, callbacks } =
    params;

  return EditorState.create({
    doc: initialDoc,
    extensions: [
      EditorState.allowMultipleSelections.of(true),
      lineNumbers(),
      history(),
      drawSelection(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      indentUnit.of("  "),
      buildQuickEditorTheme(),
      compartments.wrap.of(wrapLines ? EditorView.lineWrapping : []),
      compartments.readOnly.of(EditorState.readOnly.of(saving)),
      compartments.ariaLabel.of(
        EditorView.contentAttributes.of({ "aria-label": ariaLabel }),
      ),
      keymap.of([
        {
          key: "Mod-s",
          run: (view) => {
            if (view.composing || callbacks.isImeComposingOrRecentlyEnded?.()) {
              return false;
            }
            if (!callbacks.getSaving()) callbacks.onSave();
            return true;
          },
        },
        {
          key: "Escape",
          run: (view) => {
            if (view.composing || callbacks.isImeComposingOrRecentlyEnded?.()) {
              return false;
            }
            if (simplifySelection(view)) {
              return true;
            }
            if (!callbacks.getSaving()) callbacks.onRequestCancel();
            return true;
          },
        },
        // Intentionally omit indentWithTab so Tab keeps moving focus (WCAG 2.1.2); use Mod-] / Mod-[ to indent/outdent.
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      EditorView.domEventHandlers({
        keydown(event, view) {
          if (
            (view.composing || callbacks.isImeComposingOrRecentlyEnded?.()) &&
            (event.key === "Escape" || event.key === "Process")
          ) {
            event.stopPropagation();
          }
          return false;
        },
      }),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        const isExternalSync = update.transactions.some((tr) =>
          tr.annotation(externalSyncAnnotation),
        );
        if (isExternalSync) return;
        callbacks.onChangeDraft(
          serializeQuickEditorDoc(
            update.state.doc,
            callbacks.getLineSeparator(),
          ),
        );
      }),
    ],
  });
}

// Applies an external draft update (e.g. discard & reload) without polluting undo history.
function applyQuickEditorExternalSync(params: {
  view: EditorView;
  nextDraft: string;
  lastEmittedDraftRef: { current: string };
  lineSeparatorRef: { current: QuickEditorLineSeparator | null };
}): void {
  const { view, nextDraft, lastEmittedDraftRef, lineSeparatorRef } = params;
  if (nextDraft === lastEmittedDraftRef.current) return;
  const current = serializeQuickEditorDoc(
    view.state.doc,
    lineSeparatorRef.current ?? "\n",
  );
  if (nextDraft === current) {
    lastEmittedDraftRef.current = nextDraft;
    return;
  }
  lineSeparatorRef.current = detectLineSeparator(nextDraft);
  lastEmittedDraftRef.current = nextDraft;
  const nextDoc = view.state.toText(nextDraft);
  const main = view.state.selection.main;
  const maxPos = nextDoc.length;
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: nextDoc },
    selection: {
      anchor: Math.min(main.anchor, maxPos),
      head: Math.min(main.head, maxPos),
    },
    annotations: [
      externalSyncAnnotation.of(true),
      Transaction.addToHistory.of(false),
    ],
  });
}

// Wires IME composition listeners onto a mounted CodeMirror view so Escape/Save yield to CJK commits.
function attachQuickEditorImeListeners(
  view: EditorView,
  imeGuard: ReturnType<typeof createImeCompositionGuard>,
): () => void {
  const handleCompositionStart = () => imeGuard.onCompositionStart();
  const handleCompositionEnd = () => imeGuard.onCompositionEnd();
  view.contentDOM.addEventListener("compositionstart", handleCompositionStart);
  view.contentDOM.addEventListener("compositionend", handleCompositionEnd);
  return () => {
    view.contentDOM.removeEventListener(
      "compositionstart",
      handleCompositionStart,
    );
    view.contentDOM.removeEventListener("compositionend", handleCompositionEnd);
    imeGuard.reset();
  };
}

// Owns CodeMirror 6 mount lifecycle, IME guards, and reactive compartment updates.
export function useQuickEditorView(params: {
  draftContent: string;
  wrapLines: boolean;
  saving: boolean;
  ariaLabel: string;
  onChangeDraft: (content: string) => void;
  onSave: () => void;
  onRequestCancel: () => void;
}): RefObject<HTMLDivElement | null> {
  const { draftContent, wrapLines, saving, ariaLabel } = params;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compartmentsRef = useRef<QuickEditorCompartments | null>(null);
  const lastEmittedDraftRef = useRef(draftContent);
  const imeGuardRef = useRef(createImeCompositionGuard());
  const lineSeparatorRef = useRef<QuickEditorLineSeparator | null>(null);
  const latestRef = useRef(params);
  latestRef.current = params;

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;
    const initial = latestRef.current;
    compartmentsRef.current ??= createQuickEditorCompartments();
    lineSeparatorRef.current ??= detectLineSeparator(initial.draftContent);
    const state = createQuickEditorState({
      initialDoc: initial.draftContent,
      wrapLines: initial.wrapLines,
      saving: initial.saving,
      ariaLabel: initial.ariaLabel,
      compartments: compartmentsRef.current,
      callbacks: {
        getSaving: () => latestRef.current.saving,
        getLineSeparator: () => lineSeparatorRef.current ?? "\n",
        isImeComposingOrRecentlyEnded: () =>
          imeGuardRef.current.isComposingOrRecentlyEnded(),
        onChangeDraft: (content) => {
          lastEmittedDraftRef.current = content;
          latestRef.current.onChangeDraft(content);
        },
        onSave: () => latestRef.current.onSave(),
        onRequestCancel: () => latestRef.current.onRequestCancel(),
      },
    });
    const view = new EditorView({ state, parent });
    viewRef.current = view;
    const detachIme = attachQuickEditorImeListeners(view, imeGuardRef.current);
    view.focus();
    return () => {
      detachIme();
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    const compartments = compartmentsRef.current;
    if (!view || !compartments) return;
    view.dispatch({
      effects: [
        compartments.wrap.reconfigure(wrapLines ? EditorView.lineWrapping : []),
        compartments.readOnly.reconfigure(EditorState.readOnly.of(saving)),
        compartments.ariaLabel.reconfigure(
          EditorView.contentAttributes.of({ "aria-label": ariaLabel }),
        ),
      ],
    });
  }, [wrapLines, saving, ariaLabel]);

  useEffect(() => {
    const view = viewRef.current;
    // Never overwrite the buffer during active CJK IME composition; save-time SHA handles conflicts.
    if (!view || view.composing) return;
    applyQuickEditorExternalSync({
      view,
      nextDraft: draftContent,
      lastEmittedDraftRef,
      lineSeparatorRef,
    });
  }, [draftContent]);

  return hostRef;
}
