/**
 * Lightweight bridge routing `@` workspace reference insertions from auxiliary workbench panes
 * (such as the File Explorer context menu) into whichever Lexical composer is currently mounted and editable.
 */
import type { WorkspaceReference } from "@pamu/contracts";

export type ComposerReferenceInserter = (reference: WorkspaceReference) => void;

interface ActiveComposerEntry {
  token: symbol;
  insert: ComposerReferenceInserter;
}

let activeComposerEntry: ActiveComposerEntry | null = null;

// Registers the currently mounted editable composer so workspace panes can insert `@` references into it.
export function registerActiveComposerReferenceInserter(
  insert: ComposerReferenceInserter,
): () => void {
  const token = Symbol("active-composer");
  activeComposerEntry = { token, insert };
  return () => {
    if (activeComposerEntry?.token === token) {
      activeComposerEntry = null;
    }
  };
}

// Inserts a structured `@` workspace reference into the active editable composer, returning false if none is available.
export function insertWorkspaceReferenceIntoActiveComposer(
  reference: WorkspaceReference,
): boolean {
  if (!activeComposerEntry) return false;
  activeComposerEntry.insert(reference);
  return true;
}
