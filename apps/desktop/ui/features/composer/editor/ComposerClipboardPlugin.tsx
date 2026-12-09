/**
 * Lexical plugin handling atomic whole-node Backspace/Delete and Markdown relative-link
 * clipboard serialization (COPY / CUT) for `WorkspaceReferenceNode` tokens.
 */
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $getCharacterOffsets,
  $getSelection,
  $isElementNode,
  $isLineBreakNode,
  $isNodeSelection,
  $isRangeSelection,
  $isTextNode,
  COMMAND_PRIORITY_HIGH,
  COPY_COMMAND,
  CUT_COMMAND,
  KEY_BACKSPACE_COMMAND,
  KEY_DELETE_COMMAND,
  type LexicalEditor,
  type RangeSelection,
} from "lexical";
import { useEffect } from "react";
import { $isSlashCommandNode } from "./SlashCommandNode";
import { $isWorkspaceReferenceNode } from "./WorkspaceReferenceNode";

// Checks whether a Lexical node is an atomic inline composer token (`@` reference or `/` command).
function $isAtomicComposerTokenNode(node: unknown): boolean {
  return (
    $isWorkspaceReferenceNode(node as never) ||
    $isSlashCommandNode(node as never)
  );
}

// Serializes the active Lexical RangeSelection to plain text with workspace reference tokens as Markdown relative links.
export function $serializeRangeSelectionToMarkdown(
  selection: RangeSelection,
): string {
  if (selection.isCollapsed()) return "";
  const nodes = selection.getNodes();
  const [anchorOffset, focusOffset] = $getCharacterOffsets(selection);
  const forward = selection.anchor.isBefore(selection.focus);
  const start = forward ? anchorOffset : focusOffset;
  const end = forward ? focusOffset : anchorOffset;

  let result = "";
  let previousWasBlock = true;
  for (const [index, node] of nodes.entries()) {
    if ($isElementNode(node) && !node.isInline()) {
      if (!previousWasBlock) {
        result += "\n";
      }
      previousWasBlock = !node.isEmpty();
      continue;
    }
    previousWasBlock = false;

    if ($isWorkspaceReferenceNode(node)) {
      result += node.getMarkdown();
      continue;
    }
    if ($isLineBreakNode(node)) {
      result += "\n";
      continue;
    }
    if ($isTextNode(node)) {
      const fullText = node.getTextContent();
      const from = index === 0 ? start : 0;
      const to = index === nodes.length - 1 ? end : fullText.length;
      result += fullText.slice(from, to);
      continue;
    }
    result += node.getTextContent();
  }
  return result;
}

// Removes an immediately adjacent atomic token node on single-keystroke Backspace or Delete.
function handleAtomicReferenceDeletion(
  event: KeyboardEvent | null,
  direction: "backward" | "forward",
): boolean {
  const selection = $getSelection();
  if ($isNodeSelection(selection)) {
    const selected = selection.getNodes();
    if (selected.some($isAtomicComposerTokenNode)) {
      event?.preventDefault();
      for (const node of selected) {
        node.remove();
      }
      return true;
    }
    return false;
  }

  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return false;
  }

  const { anchor } = selection;
  const anchorNode = anchor.getNode();

  if (direction === "backward") {
    if (anchor.type === "text" && anchor.offset === 0) {
      const previous = anchorNode.getPreviousSibling();
      if ($isAtomicComposerTokenNode(previous)) {
        event?.preventDefault();
        previous?.remove();
        return true;
      }
    } else if (
      anchor.type === "element" &&
      anchor.offset > 0 &&
      $isElementNode(anchorNode)
    ) {
      const previous = anchorNode.getChildAtIndex(anchor.offset - 1);
      if ($isAtomicComposerTokenNode(previous)) {
        event?.preventDefault();
        previous?.remove();
        return true;
      }
    }
    return false;
  }

  if (
    anchor.type === "text" &&
    anchor.offset === anchorNode.getTextContentSize()
  ) {
    const next = anchorNode.getNextSibling();
    if ($isAtomicComposerTokenNode(next)) {
      event?.preventDefault();
      next?.remove();
      return true;
    }
  } else if (anchor.type === "element" && $isElementNode(anchorNode)) {
    const next = anchorNode.getChildAtIndex(anchor.offset);
    if ($isAtomicComposerTokenNode(next)) {
      event?.preventDefault();
      next?.remove();
      return true;
    }
  }
  return false;
}

// Registers Markdown copy/cut serialization and single-keystroke atomic token deletion on a LexicalEditor.
export function registerComposerClipboardAndAtomicDelete(
  editor: LexicalEditor,
): () => void {
  const handleClipboard = (
    event: ClipboardEvent | KeyboardEvent | null,
    cut: boolean,
  ): boolean => {
    if (!event || !("clipboardData" in event) || !event.clipboardData) {
      return false;
    }
    const selection = $getSelection();
    if ($isNodeSelection(selection)) {
      const nodes = selection.getNodes();
      if (nodes.length === 0) return false;
      const serialized = nodes
        .map((node) =>
          $isWorkspaceReferenceNode(node)
            ? node.getMarkdown()
            : node.getTextContent(),
        )
        .join("");
      try {
        event.clipboardData.setData("text/plain", serialized);
      } catch {
        event.preventDefault();
        return true;
      }
      event.preventDefault();
      if (cut && editor.isEditable()) {
        for (const node of nodes) {
          node.remove();
        }
      }
      return true;
    }

    if (!$isRangeSelection(selection) || selection.isCollapsed()) {
      return false;
    }

    const serialized = $serializeRangeSelectionToMarkdown(selection);
    try {
      event.clipboardData.setData("text/plain", serialized);
    } catch {
      event.preventDefault();
      return true;
    }
    event.preventDefault();
    if (cut && editor.isEditable()) {
      selection.removeText();
    }
    return true;
  };

  const unregisterCopy = editor.registerCommand(
    COPY_COMMAND,
    (event) => handleClipboard(event, false),
    COMMAND_PRIORITY_HIGH,
  );
  const unregisterCut = editor.registerCommand(
    CUT_COMMAND,
    (event) => handleClipboard(event, true),
    COMMAND_PRIORITY_HIGH,
  );
  const unregisterBackspace = editor.registerCommand(
    KEY_BACKSPACE_COMMAND,
    (event) => handleAtomicReferenceDeletion(event, "backward"),
    COMMAND_PRIORITY_HIGH,
  );
  const unregisterDelete = editor.registerCommand(
    KEY_DELETE_COMMAND,
    (event) => handleAtomicReferenceDeletion(event, "forward"),
    COMMAND_PRIORITY_HIGH,
  );

  return () => {
    unregisterCopy();
    unregisterCut();
    unregisterBackspace();
    unregisterDelete();
  };
}

// Lexical React plugin wiring clipboard Markdown serialization and atomic Backspace/Delete behavior.
export function ComposerClipboardPlugin() {
  const [editor] = useLexicalComposerContext();
  useEffect(() => registerComposerClipboardAndAtomicDelete(editor), [editor]);
  return null;
}
