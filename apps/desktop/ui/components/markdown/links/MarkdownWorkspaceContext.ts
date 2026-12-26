/**
 * React contexts binding active execution-root workspace metadata and nested-link guards
 * inside `MarkdownContent` and user message reference chips without importing `ui/features`.
 */
import { createContext, useContext } from "react";

export interface MarkdownWorkspaceContextValue {
  workspaceId: string;
  worktreePath: string | null;
  rootKey: string;
  executionPath: string;
  isGitRepo?: boolean;
  /** Optional POSIX directory relative to `executionPath` for resolving relative links inside previewed `.md` files. */
  baseDir?: string | null;
}

export const MarkdownWorkspaceContext =
  createContext<MarkdownWorkspaceContextValue | null>(null);

// Returns the active workspace execution-root context bound around a Markdown or turn surface.
export function useMarkdownWorkspaceContext(): MarkdownWorkspaceContextValue | null {
  return useContext(MarkdownWorkspaceContext);
}

/** Prevents inline code spans inside Markdown links from emitting nested interactive buttons. */
export const InsideMarkdownLinkContext = createContext<boolean>(false);

// Returns true when rendering descendants already enclosed inside a Markdown link trigger.
export function useInsideMarkdownLink(): boolean {
  return useContext(InsideMarkdownLinkContext);
}
