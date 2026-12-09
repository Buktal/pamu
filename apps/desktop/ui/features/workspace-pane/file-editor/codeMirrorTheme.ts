/**
 * CodeMirror 6 semantic theme and syntax highlighting bound strictly to App.css CSS variables.
 * Contains zero hardcoded color literals so Light and Dark themes stay synchronized with Pamu's design system.
 */
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { ResolvedThemeMode } from "@/lib/theme";

// Syntax highlight style mapping Lezer tags to App.css semantic syntax tokens.
const pamuSyntaxHighlightStyle = HighlightStyle.define([
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    color: "var(--syntax-comment)",
    fontStyle: "italic",
  },
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.operatorKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
    ],
    color: "var(--syntax-keyword)",
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.character, tags.regexp],
    color: "var(--syntax-string)",
  },
  {
    tag: [
      tags.number,
      tags.integer,
      tags.float,
      tags.bool,
      tags.atom,
      tags.null,
    ],
    color: "var(--syntax-number)",
  },
  { tag: [tags.variableName, tags.self], color: "var(--syntax-variable)" },
  {
    tag: [tags.propertyName, tags.definition(tags.propertyName)],
    color: "var(--syntax-property)",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.variableName),
    ],
    color: "var(--syntax-function)",
  },
  {
    tag: [
      tags.typeName,
      tags.className,
      tags.namespace,
      tags.macroName,
      tags.labelName,
    ],
    color: "var(--syntax-type)",
  },
  {
    tag: [
      tags.operator,
      tags.compareOperator,
      tags.logicOperator,
      tags.arithmeticOperator,
      tags.updateOperator,
    ],
    color: "var(--syntax-operator)",
  },
  {
    tag: [
      tags.punctuation,
      tags.separator,
      tags.bracket,
      tags.paren,
      tags.brace,
      tags.squareBracket,
      tags.angleBracket,
    ],
    color: "var(--syntax-punctuation)",
  },
  {
    tag: [tags.tagName, tags.standard(tags.tagName)],
    color: "var(--syntax-tag)",
  },
  { tag: [tags.attributeName], color: "var(--syntax-attribute)" },
  {
    tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3],
    color: "var(--syntax-heading)",
    fontWeight: "600",
  },
  {
    tag: [tags.link, tags.url],
    color: "var(--syntax-link)",
    textDecoration: "underline",
  },
  { tag: [tags.strong], fontWeight: "600" },
  { tag: [tags.emphasis], fontStyle: "italic" },
  { tag: [tags.strikethrough], textDecoration: "line-through" },
  {
    tag: [tags.invalid],
    color: "var(--syntax-invalid)",
    textDecoration: "underline wavy",
  },
]);

// Semantic styles for the CodeMirror editor surface, gutters, selections, and brackets.
const EDITOR_SURFACE_STYLES: Parameters<typeof EditorView.theme>[0] = {
  "&": {
    height: "100%",
    backgroundColor: "var(--background)",
    color: "var(--foreground)",
    fontSize: "var(--code-font-size)",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    fontVariantLigatures: "none",
    lineHeight: "var(--code-line-height)",
    overscrollBehavior: "contain",
  },
  ".cm-content": {
    padding: "8px 0",
    caretColor: "var(--editor-cursor)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--editor-cursor)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--background)",
    color: "var(--editor-gutter-foreground)",
    borderRight: "1px solid var(--border-subtle)",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 8px 0 12px",
    minWidth: "36px",
    fontVariantNumeric: "tabular-nums",
  },
  ".cm-foldGutter .cm-gutterElement": {
    width: "14px",
    color: "var(--editor-gutter-foreground)",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--editor-active-line)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--editor-active-line)",
    color: "var(--foreground)",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    {
      backgroundColor: "var(--editor-selection)",
    },
  ".cm-selectionMatch": {
    backgroundColor: "var(--find-highlight)",
  },
  ".cm-searchMatch": {
    backgroundColor: "var(--find-highlight)",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "var(--find-highlight-active)",
  },
  "&.cm-focused .cm-matchingBracket, &.cm-focused .cm-nonmatchingBracket": {
    backgroundColor: "var(--editor-matching-bracket)",
    outline: "1px solid var(--border-hover)",
  },
};

// Semantic styles for the built-in CodeMirror search panel and form controls.
const SEARCH_PANEL_STYLES: Parameters<typeof EditorView.theme>[0] = {
  ".cm-panels": {
    backgroundColor: "var(--panel)",
    color: "var(--foreground)",
  },
  ".cm-panels.cm-panels-top": {
    borderBottom: "1px solid var(--border-subtle)",
  },
  ".cm-panels.cm-panels-bottom": {
    borderTop: "1px solid var(--border-subtle)",
  },
  ".cm-panel.cm-search": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
    padding: "6px 10px",
    fontFamily: "var(--font-sans)",
    fontSize: "var(--text-ui-sm)",
  },
  ".cm-panel.cm-search input, .cm-panel.cm-search button, .cm-panel.cm-search label":
    {
      margin: "0",
    },
  ".cm-panel.cm-search br": {
    flexBasis: "100%",
    height: "0",
  },
  ".cm-panel.cm-search .cm-textfield": {
    flex: "1 1 140px",
    minWidth: "0",
  },
  ".cm-panel.cm-search input[type=checkbox]": {
    margin: "0",
    accentColor: "var(--ring)",
  },
  ".cm-panel.cm-search label": {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    fontSize: "var(--text-ui-xs)",
    color: "var(--muted-foreground)",
  },
  ".cm-textfield": {
    height: "24px",
    padding: "0 8px",
    border: "1px solid var(--input-border)",
    borderRadius: "6px",
    backgroundColor: "var(--input)",
    color: "var(--foreground)",
    fontSize: "var(--text-ui-sm)",
  },
  ".cm-textfield:focus": {
    outline: "none",
    borderColor: "var(--ring)",
  },
  ".cm-button": {
    height: "24px",
    padding: "0 8px",
    border: "1px solid var(--border)",
    borderRadius: "6px",
    backgroundImage: "none",
    backgroundColor: "var(--surface)",
    color: "var(--foreground)",
    fontSize: "var(--text-ui-xs)",
    cursor: "pointer",
  },
  ".cm-button:hover": {
    backgroundColor: "var(--surface-hover)",
  },
  ".cm-panel.cm-search [name=close]": {
    position: "static",
    order: "-1",
    marginLeft: "auto",
    padding: "0 6px",
    color: "var(--muted-foreground)",
    fontSize: "var(--text-ui-base)",
    lineHeight: "24px",
    cursor: "pointer",
  },
};

// Semantic styles for floating CodeMirror tooltips and autocomplete lists.
const TOOLTIP_STYLES: Parameters<typeof EditorView.theme>[0] = {
  ".cm-tooltip": {
    border: "1px solid var(--border)",
    borderRadius: "8px",
    backgroundColor: "var(--popover)",
    color: "var(--popover-foreground)",
    overflow: "hidden",
  },
  ".cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-ui-sm)",
  },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--selected)",
    color: "var(--foreground)",
  },
};

// Builds the semantic CodeMirror 6 theme extension synchronized to Light or Dark mode.
export function createPamuCodeMirrorTheme(
  themeMode: ResolvedThemeMode,
): Extension {
  const chromeTheme = EditorView.theme(
    {
      ...EDITOR_SURFACE_STYLES,
      ...SEARCH_PANEL_STYLES,
      ...TOOLTIP_STYLES,
    },
    { dark: themeMode === "dark" },
  );

  return [chromeTheme, syntaxHighlighting(pamuSyntaxHighlightStyle)];
}
